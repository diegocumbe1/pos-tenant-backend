import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { PlatformPaymentProof } from '@prisma/client';
import { calendarDayCO, formatCOP } from '../common/date.util';
import { WebPushProvider } from '../notifications/web-push.provider';
import {
  PAYMENT_PROOF_ALERT,
  recordPlatformAlert,
} from '../platform/alerts/platform-push';
import { PlatformService } from '../platform/platform.service';
import { PlanPricingService } from '../platform/pricing/plan-pricing.service';
import { lockedMonthlyCOPAt } from '../platform/pricing/subscription-price';
import { normalizePhone } from '../platform-messaging/phone.util';
import {
  PLATFORM_BRANCH_ID,
  PLATFORM_TENANT_ID,
} from '../platform-messaging/platform-messaging.constants';
import { MessageSenderService } from '../platform-messaging/services/message-sender.service';
import { PrismaService } from '../prisma/prisma.service';
import { SupabaseService } from '../supabase/supabase.service';
import type { WhatsAppMessageEvent } from '../whatsapp/whatsapp-session.manager';
import { ConfirmPaymentProofDto } from './payment-proofs.dto';
import {
  hasChargeNear,
  isProofMime,
  quickConfirmBlockers,
  suggestedPeriod,
} from './payment-proof-rules';

/** Más que esto no es una captura de un comprobante. */
const MAX_BYTES = 10 * 1024 * 1024;

const EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'application/pdf': 'pdf',
};

const proofsPage = (id: string) => `/admin/alerts?proof=${id}`;

/**
 * Comprobantes de pago que llegan al WhatsApp de Lynko.
 *
 * Detecta, guarda y avisa; NO aprueba. El pago solo queda registrado cuando el
 * super-admin toca "Confirmar", porque una captura de Nequi se falsifica fácil y
 * la única prueba real de que la plata llegó es la app del banco.
 */
@Injectable()
export class PaymentProofsService {
  private readonly logger = new Logger(PaymentProofsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly supabase: SupabaseService,
    private readonly webPush: WebPushProvider,
    private readonly platform: PlatformService,
    private readonly pricing: PlanPricingService,
    private readonly sender: MessageSenderService,
  ) {}

  // ─── Detección ─────────────────────────────────────────────────────────────

  /** Nunca lanza: un adjunto raro no puede tumbar la sesión de WhatsApp. */
  @OnEvent('wa.message')
  async onMessage(event: WhatsAppMessageEvent) {
    if (
      event.tenantId !== PLATFORM_TENANT_ID ||
      event.branchId !== PLATFORM_BRANCH_ID ||
      event.fromMe ||
      !event.hasMedia ||
      !event.downloadMedia ||
      !event.messageId
    ) {
      return;
    }
    try {
      await this.capture(event);
    } catch (error) {
      this.logger.warn(
        `Comprobante de ${event.phone ?? event.chatId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async capture(event: WhatsAppMessageEvent) {
    if (!event.phone) {
      // Chat con id oculto (@lid) sin teléfono resoluble: no hay cómo saber de
      // qué cliente es, y adivinar sería peor que no avisar.
      this.logger.debug(`Adjunto sin teléfono resoluble en ${event.chatId}`);
      return;
    }
    const exists = await this.prisma.platformPaymentProof.findUnique({
      where: { waMessageId: event.messageId! },
      select: { id: true },
    });
    if (exists) return;

    const today = calendarDayCO(new Date());
    const tenant = await this.tenantForPhone(event.phone, today);
    if (!tenant) return;

    const media = await event.downloadMedia!();
    if (!media || !isProofMime(media.mimetype)) return;
    const buffer = Buffer.from(media.data, 'base64');
    if (buffer.length > MAX_BYTES) return;

    const mime = media.mimetype.split(';')[0].trim().toLowerCase();
    const ext = EXT[mime] ?? (mime === 'application/pdf' ? 'pdf' : 'jpg');
    const safeId = event.messageId!.replace(/[^a-zA-Z0-9_-]/g, '_');
    const storagePath = `platform/payment-proofs/${tenant.id}/${safeId}.${ext}`;
    await this.supabase.uploadPrivateFile({
      path: storagePath,
      buffer,
      contentType: mime,
    });

    const proof = await this.prisma.platformPaymentProof.create({
      data: {
        tenantId: tenant.id,
        phone: event.phone,
        chatId: event.chatId,
        waMessageId: event.messageId!,
        mimeType: mime,
        storagePath,
        caption: event.body?.trim() || null,
      },
    });

    const amount = await this.monthlyAmount(tenant.id).catch(() => null);
    await recordPlatformAlert(this.prisma, this.webPush, this.logger, {
      type: PAYMENT_PROOF_ALERT,
      tenantId: tenant.id,
      title: `Comprobante de ${tenant.name}`,
      body: amount
        ? `Llegó un posible comprobante por WhatsApp. Pago sugerido: ${formatCOP(amount)}. Revísalo y confirma.`
        : 'Llegó un posible comprobante por WhatsApp. Revísalo y confirma.',
      url: proofsPage(proof.id),
    });
  }

  /**
   * El cliente al que pertenece el teléfono: contacto de cobro o dueño/admin.
   * Si el mismo número maneja varios negocios, gana el que vence primero. Un
   * negocio en combo se resuelve al principal, que es el que se cobra.
   */
  private async tenantForPhone(phone: string, today: string) {
    const [contacts, owners] = await Promise.all([
      this.prisma.billingContact.findMany({
        select: { tenantId: true, phone: true, whatsapp: true },
      }),
      this.prisma.user.findMany({
        where: {
          isActive: true,
          tenantId: { not: null },
          phone: { not: null },
          role: { code: { in: ['OWNER', 'ADMIN'] } },
        },
        select: { tenantId: true, phone: true },
      }),
    ]);
    const same = (raw: string | null | undefined) => {
      if (!raw) return false;
      try {
        return normalizePhone(raw) === phone;
      } catch {
        return false;
      }
    };
    const ids = new Set<string>();
    for (const c of contacts) {
      if (same(c.whatsapp) || same(c.phone)) ids.add(c.tenantId);
    }
    for (const o of owners) {
      if (o.tenantId && same(o.phone)) ids.add(o.tenantId);
    }
    if (ids.size === 0) return null;

    const tenants = await this.prisma.tenant.findMany({
      where: { id: { in: [...ids] }, deletedAt: null },
      select: {
        id: true,
        name: true,
        billingGroup: { select: { isActive: true, name: true, primaryTenantId: true } },
        subscription: {
          select: {
            status: true,
            billingCycle: true,
            trialEndsAt: true,
            nextPaymentDueAt: true,
            currentPeriodEnd: true,
            graceEndsAt: true,
          },
        },
      },
    });
    const candidates = tenants
      .filter((t) => t.subscription && hasChargeNear(today, t.subscription))
      .map((t) => {
        const group = t.billingGroup?.isActive ? t.billingGroup : null;
        return {
          id: group?.primaryTenantId ?? t.id,
          name: (group?.name ?? t.name).trim(),
          due: (t.subscription!.nextPaymentDueAt ?? t.subscription!.currentPeriodEnd).getTime(),
        };
      })
      .sort((a, b) => a.due - b.due);
    return candidates[0] ?? null;
  }

  // ─── Consola ───────────────────────────────────────────────────────────────

  async list(status: 'pending' | 'all' = 'pending') {
    const proofs = await this.prisma.platformPaymentProof.findMany({
      where: status === 'pending' ? { status: 'pending' } : {},
      orderBy: { receivedAt: 'desc' },
      take: 50,
    });
    const today = calendarDayCO(new Date());
    const out: Awaited<ReturnType<PaymentProofsService['view']>>[] = [];
    for (const proof of proofs) {
      out.push(await this.view(proof, today));
    }
    return { proofs: out };
  }

  /** Lo que ve la consola: la imagen, el cliente y el pago que se registraría. */
  private async view(
    proof: PlatformPaymentProof,
    today: string,
  ) {
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: proof.tenantId },
      select: {
        name: true,
        billingGroup: { select: { isActive: true } },
        subscription: {
          select: {
            status: true,
            billingCycle: true,
            trialEndsAt: true,
            nextPaymentDueAt: true,
            currentPeriodEnd: true,
            graceEndsAt: true,
          },
        },
      },
    });
    const sub = tenant?.subscription ?? null;
    const lastPayment = await this.prisma.subscriptionPayment.findFirst({
      where: { tenantId: proof.tenantId, kind: 'payment' },
      orderBy: { paidAt: 'desc' },
      select: { installmentNo: true, balanceAfter: true },
    });
    const blockers = sub
      ? quickConfirmBlockers({
          billingCycle: sub.billingCycle,
          inCombo: !!tenant?.billingGroup?.isActive,
          openInstallmentPlan:
            !!lastPayment?.installmentNo && (lastPayment.balanceAfter ?? 0) > 0,
        })
      : ['La cuenta no tiene suscripción: regístralo desde la ficha.'];
    const amount =
      proof.status === 'pending'
        ? await this.monthlyAmount(proof.tenantId).catch(() => null)
        : null;
    if (proof.status === 'pending' && !amount) {
      blockers.push('No se pudo calcular el valor del plan: regístralo desde la ficha.');
    }

    return {
      id: proof.id,
      tenantId: proof.tenantId,
      tenantName: tenant?.name ?? '—',
      phone: proof.phone,
      caption: proof.caption,
      mimeType: proof.mimeType,
      fileUrl: await this.supabase.createPrivateSignedUrl(proof.storagePath, 3600),
      receivedAt: proof.receivedAt.toISOString(),
      status: proof.status,
      paymentId: proof.paymentId,
      suggestion:
        sub && amount
          ? { amount, ...suggestedPeriod(today, sub) }
          : null,
      blockers,
    };
  }

  /**
   * Valor mensual del plan a la fecha de hoy: el precio fijado por el admin si
   * existe, si no la tarifa de lista. Es el mismo cálculo del link de cobro.
   */
  private async monthlyAmount(tenantId: string): Promise<number | null> {
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: {
        plan: true,
        vertical: { select: { code: true } },
        subscription: {
          select: {
            agreedPriceLockedAt: true,
            discountEndsAt: true,
            agreedPriceCOP: true,
            priceCOP: true,
          },
        },
      },
    });
    const sub = tenant?.subscription;
    // Solo si la vigencia del precio pactado sigue en pie hoy.
    const locked = lockedMonthlyCOPAt(sub, new Date());
    if (!tenant?.vertical?.code) return locked ?? sub?.priceCOP ?? null;
    try {
      const q = await this.pricing.quoteCharge({
        verticalCode: tenant.vertical.code,
        planCode: tenant.plan,
        termMonths: 1,
        agreedMonthlyCOP: locked,
      });
      return q.amount;
    } catch {
      return locked ?? sub?.priceCOP ?? null;
    }
  }

  /**
   * Registra el pago y le manda al cliente la confirmación por WhatsApp. El
   * comprobante se reclama antes de registrar: dos toques (o dos celulares) no
   * pueden crear dos pagos.
   */
  async confirm(id: string, dto: ConfirmPaymentProofDto, actorUserId: string) {
    const proof = await this.prisma.platformPaymentProof.findUnique({
      where: { id },
    });
    if (!proof) throw new NotFoundException('Comprobante no encontrado');
    if (proof.status !== 'pending') {
      throw new ConflictException('Este comprobante ya se resolvió.');
    }
    const current = await this.view(proof, calendarDayCO(new Date()));
    if (current.blockers.length > 0) {
      throw new BadRequestException(current.blockers.join(' '));
    }
    const suggestion = current.suggestion!;
    const amount = dto.amount ?? suggestion.amount;
    const periodStart = dto.periodStart ?? suggestion.periodStart;
    const periodEnd = dto.periodEnd ?? suggestion.periodEnd;
    if (periodEnd <= periodStart) {
      throw new BadRequestException('El fin del periodo debe ser posterior al inicio.');
    }

    const claimed = await this.prisma.platformPaymentProof.updateMany({
      where: { id, status: 'pending' },
      data: { status: 'confirmed', resolvedBy: actorUserId, resolvedAt: new Date() },
    });
    if (claimed.count === 0) {
      throw new ConflictException('Este comprobante ya se resolvió.');
    }

    let payment: { id: string };
    try {
      payment = await this.platform.createPayment(
        proof.tenantId,
        {
          amount,
          currency: 'COP',
          method: 'bank_transfer',
          periodStart,
          periodEnd,
          paidAt: proof.receivedAt.toISOString(),
          termMonths: 1,
          note: 'Comprobante recibido por WhatsApp',
          extendPeriod: true,
        },
        actorUserId,
      );
    } catch (error) {
      // Sin pago no hay comprobante confirmado: vuelve a quedar pendiente.
      await this.prisma.platformPaymentProof.update({
        where: { id },
        data: { status: 'pending', resolvedBy: null, resolvedAt: null },
      });
      throw error;
    }
    await this.prisma.platformPaymentProof.update({
      where: { id },
      data: { paymentId: payment.id },
    });

    // El pago ya quedó: si el mensaje falla se informa, pero no se deshace nada.
    let receipt: { status: 'sent' | 'failed' | 'skipped'; error?: string } = {
      status: 'skipped',
    };
    if (dto.sendReceipt ?? true) {
      try {
        const { results } = await this.sender.send(
          proof.tenantId,
          { templateKey: 'payment_received', channels: ['whatsapp'] },
          actorUserId,
        );
        const wa = results[0];
        receipt = wa
          ? { status: wa.status, error: wa.error }
          : { status: 'skipped' };
      } catch (error) {
        receipt = {
          status: 'failed',
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }

    return { paymentId: payment.id, receipt };
  }

  async dismiss(id: string, actorUserId: string) {
    const { count } = await this.prisma.platformPaymentProof.updateMany({
      where: { id, status: 'pending' },
      data: { status: 'dismissed', resolvedBy: actorUserId, resolvedAt: new Date() },
    });
    if (count === 0) {
      throw new ConflictException('Este comprobante ya se resolvió o no existe.');
    }
    return { dismissed: true };
  }
}
