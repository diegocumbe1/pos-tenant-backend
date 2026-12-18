import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, SubscriptionCharge } from '@prisma/client';
import { randomBytes } from 'node:crypto';
import { addBusinessDaysFromDate } from '../../common/business-days';
import { PrismaService } from '../../prisma/prisma.service';
import { PlatformService } from '../../platform/platform.service';
import { PlanPricingService } from '../../platform/pricing/plan-pricing.service';
import { lockedMonthlyCOPAt } from '../../platform/pricing/subscription-price';
import { calendarDayCO, dayEndCO, dayStartCO } from '../../common/date.util';
import { buildReference, copToCents } from '../checkout-url';
import {
  WompiEvent,
  WompiTransactionView,
  checksumMatches,
  readTransaction,
} from '../event-checksum';
import { CreateChargeDto } from '../dto/platform-gateway.dto';
import { FeeMethod, quoteFee } from '../fee-calculator';
import { FeeRatesService } from './fee-rates.service';
import { GatewaySettingsService } from './gateway-settings.service';
import { GroupChargesService } from './group-charges.service';
import { WompiClient } from './wompi.client';
import {
  PromoCodesService,
  PromoEvaluation,
} from '../promo-codes/promo-codes.service';

/**
 * Traduce el medio que reporta Wompi al vocabulario de tarifas. Todo lo que
 * cobramos por checkout es tarjeta EN LÍNEA: el datáfono no pasa por aquí, se
 * registra a mano, pero la tarifa existe para poder simularlo.
 */
function toFeeMethod(paymentMethodType: string | null): FeeMethod {
  switch (paymentMethodType) {
    case 'CARD':
      return 'CARD_ONLINE';
    case 'PSE':
      return 'PSE';
    case 'NEQUI':
    case 'DAVIPLATA':
    case 'BANCOLOMBIA_TRANSFER':
    case 'BANCOLOMBIA_QR':
      return 'NEQUI';
    default:
      // Ante la duda, la tarifa más cara: preferible sobreestimar el costo que
      // creer que un cobro dejó más de lo que dejó.
      return 'CARD_ONLINE';
  }
}

/** Suma días hábiles de Colombia (lunes a viernes, sin festivos). */
function addBusinessDays(from: Date, days: number): Date {
  return addBusinessDaysFromDate(from, days);
}

/** Token del enlace público: 144 bits, base64url (24 caracteres). */
const newPublicToken = (): string => randomBytes(18).toString('base64url');
const PUBLIC_TOKEN_RE = /^[A-Za-z0-9_-]{20,64}$/;

/** Quién queda como autor del pago cuando lo registra la pasarela y no una persona. */
const WEBHOOK_ACTOR = 'wompi-webhook';

/** Qué pasó con un evento o una verificación. Se guarda en la bitácora. */
export type SettleOutcome =
  | 'paid'
  | 'duplicate'
  | 'pending'
  | 'not_approved'
  | 'amount_mismatch'
  | 'unknown_reference'
  | 'bad_checksum'
  | 'not_configured'
  | 'wrong_environment'
  | 'error';

export interface SettleResult {
  outcome: SettleOutcome;
  detail: string;
  chargeId?: string;
}

@Injectable()
export class ChargesService {
  private readonly logger = new Logger(ChargesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly wompi: WompiClient,
    private readonly settings: GatewaySettingsService,
    private readonly platform: PlatformService,
    private readonly pricing: PlanPricingService,
    private readonly rates: FeeRatesService,
    private readonly groupCharges: GroupChargesService,
    private readonly promos: PromoCodesService,
  ) {}

  // ─── Cobros ─────────────────────────────────────────────────────────────────

  async list(tenantId: string) {
    const charges = await this.prisma.subscriptionCharge.findMany({
      where: { tenantId },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    return { charges };
  }

  /**
   * Cuánto costaría cobrarle N meses por adelantado a este tenant, hoy.
   *
   * El super-admin ya no tiene que sacar la cuenta a mano: el formulario pide
   * esto al cambiar el término y muestra lista / descuento comercial /
   * descuento por anticipo / total. Antes el monto se escribía a ojo, y como el
   * formulario no mandaba `listAmount`, TODO cobro quedaba con `discountAmount
   * = 0` — o sea, la rebaja por pagar seis meses no existía en los libros.
   */
  async quote(tenantId: string, termMonths: number) {
    const tenant = await this.prisma.tenant.findFirst({
      where: { id: tenantId, deletedAt: null },
      include: { subscription: true, vertical: { select: { code: true } } },
    });
    if (!tenant) throw new NotFoundException(`Tenant ${tenantId} not found`);
    if (!tenant.vertical?.code) {
      throw new BadRequestException('El tenant no tiene vertical asignada');
    }
    const now = new Date();
    const due =
      tenant.subscription?.nextPaymentDueAt ??
      tenant.subscription?.currentPeriodEnd ??
      null;
    const chargeDate = due && due > now ? due : now;

    return this.pricing.quoteCharge({
      verticalCode: tenant.vertical.code,
      planCode: tenant.plan,
      termMonths,
      // Solo un precio FIJADO por el admin manda sobre la lista (y así un
      // cliente con tarifa negociada no recibe la rebaja dos veces). Sin eso,
      // el cobro va con la tarifa de hoy: lo guardado puede ser la lista de
      // cuando se asignó el plan, con una tasa que ya cambió. Y solo si su
      // vigencia cubre el cobro que viene (el vencimiento, o hoy si ya pasó).
      agreedMonthlyCOP: lockedMonthlyCOPAt(tenant.subscription, chargeDate),
    });
  }

  async create(tenantId: string, dto: CreateChargeDto, actorUserId: string) {
    const tenant = await this.prisma.tenant.findFirst({
      where: { id: tenantId, deletedAt: null },
      include: { subscription: true },
    });
    if (!tenant) throw new NotFoundException(`Tenant ${tenantId} not found`);
    // Un negocio en combo se cobra con el link del combo. Un cobro suelto aquí
    // le cobraría a precio de lista y desalinearía su vencimiento del grupo.
    if (tenant.billingGroupId) {
      throw new BadRequestException(
        'Este negocio está en un combo: genera el cobro desde el combo para que lleve el descuento y quede alineado.',
      );
    }

    let amount = dto.amount;
    let listAmount = dto.listAmount ?? amount;
    let discountReason = dto.discountReason;
    const termMonths = dto.termMonths ?? 1;

    // Con código, el monto lo calcula el servidor desde la tabla: lo que mande
    // el formulario no cuenta. Así un código siempre descuenta lo mismo.
    let promo: PromoEvaluation | null = null;
    if (dto.promoCode?.trim()) {
      const preview = await this.previewPromo(
        tenantId,
        dto.promoCode,
        termMonths,
      );
      promo = preview.evaluation;
      amount = preview.amount;
      listAmount = preview.listAmount;
      discountReason = preview.discountReason;
    }

    if (!Number.isInteger(amount) || amount <= 0) {
      throw new BadRequestException('El monto debe ser un entero mayor que 0');
    }

    // Un día suelto ('2027-01-16') es día COLOMBIANO. `new Date()` lo leería
    // como medianoche UTC (15-ene 19:00 en Colombia) y el periodo, el
    // recordatorio y el pago saldrían corridos un día.
    const periodStart = dayStartCO(dto.periodStart);
    const periodEnd = dayEndCO(dto.periodEnd);
    if (periodEnd <= periodStart) {
      throw new BadRequestException('El periodo termina antes de empezar');
    }

    const expiresAt = dto.expiresAt ? new Date(dto.expiresAt) : null;
    const reference = buildReference({
      tenantSlug: tenant.name,
      period: calendarDayCO(periodStart).replace(/-/g, '').slice(0, 6),
      nonce: randomBytes(4).toString('hex'),
    });

    // Cobro manual (Bre-B, transferencia): la cuenta de cobro existe igual,
    // pero sin link de tarjeta. Bre-B no cuesta comisión, así que no tiene por
    // qué pasar por Wompi. Se paga con `registerManual`.
    const provider = dto.provider ?? 'wompi';

    // Se arma el link ANTES de guardar: si la pasarela está mal configurada, el
    // cobro no debería quedar creado en un estado que nadie puede pagar.
    const checkout =
      provider === 'wompi'
        ? await this.wompi.buildCheckout({
            reference,
            amountCOP: amount,
            expiresAt,
            customer: dto.customerEmail
              ? { email: dto.customerEmail }
              : undefined,
          })
        : null;

    if (listAmount < amount) {
      throw new BadRequestException(
        'El precio de lista no puede ser menor que el monto a cobrar',
      );
    }
    return this.prisma.$transaction(async (tx) => {
      const charge = await tx.subscriptionCharge.create({
        data: {
          tenantId,
          subscriptionId: tenant.subscription?.id ?? null,
          plan: tenant.plan,
          termMonths,
          periodStart,
          periodEnd,
          listAmount,
          discountAmount: Math.max(0, listAmount - amount),
          discountReason,
          amount,
          provider,
          reference,
          // La columna no admite NULL: vacío = sin link (igual que las líneas de
          // un combo). La vista pública lo entrega como null.
          checkoutUrl: checkout?.url ?? '',
          publicToken: newPublicToken(),
          expiresAt,
          createdByUserId: actorUserId,
        },
      });
      // Misma transacción: si el código ya no se puede reservar (otro admin lo
      // usó para esta cuenta un segundo antes), no queda un cobro con descuento
      // sin su canje.
      if (promo) {
        await this.promos.reserve(tx, promo, tenantId, charge.id, actorUserId);
      }
      return charge;
    });
  }

  /**
   * ¿Aplica el código a esta cuenta? Devuelve el cobro como quedaría: lista,
   * lo que da la tabla (anticipo y precio pactado incluidos), el descuento del
   * código y el total. Lanza con el motivo si no aplica.
   */
  async previewPromo(tenantId: string, rawCode: string, termMonths: number) {
    const [quote, tenant] = await Promise.all([
      this.quote(tenantId, termMonths),
      this.prisma.tenant.findUnique({
        where: { id: tenantId },
        select: { subscription: { select: { discountReason: true } } },
      }),
    ]);
    const evaluation = await this.promos.evaluate(
      tenantId,
      rawCode,
      termMonths,
      {
        listAmount: quote.listAmount,
        amount: quote.amount,
      },
    );
    const reasons = [
      quote.commercialDiscount > 0
        ? (tenant?.subscription?.discountReason ?? 'Precio pactado')
        : null,
      quote.termDiscount > 0
        ? `Anticipo ${termMonths} meses (${(quote.discountBps / 100).toFixed(0)}%)`
        : null,
      evaluation.reason,
    ].filter(Boolean);
    return {
      evaluation,
      code: evaluation.code,
      percentBps: evaluation.percentBps,
      description: evaluation.promo.description,
      termMonths,
      listAmount: quote.listAmount,
      baseAmount: quote.amount,
      promoDiscount: evaluation.discount,
      amount: evaluation.amount,
      discountReason: reasons.join(' · '),
    };
  }

  /**
   * Enlace público del ticket. Los cobros nuevos ya nacen con token; los
   * anteriores no, y este método se lo pone la primera vez que el admin pide
   * el enlace. Idempotente: si ya tiene, devuelve el mismo (el link que ya se
   * mandó por WhatsApp no cambia).
   */
  async ensurePublicToken(chargeId: string): Promise<{ token: string }> {
    const charge = await this.loadCharge(chargeId);
    if (charge.publicToken) return { token: charge.publicToken };
    // updateMany con la condición `publicToken: null` evita que dos clics
    // simultáneos generen dos tokens distintos y el primero quede huérfano.
    const token = newPublicToken();
    await this.prisma.subscriptionCharge.updateMany({
      where: { id: chargeId, publicToken: null },
      data: { publicToken: token },
    });
    const fresh = await this.loadCharge(chargeId);
    return { token: fresh.publicToken as string };
  }

  /**
   * Lo que ve el cliente en `/cobro/<token>`. Sin login, así que aquí se decide
   * qué sale: nada de comisiones, conciliación, ids de Wompi ni del tenant.
   * El link de pago solo se entrega mientras el cobro se puede pagar.
   */
  async getPublicView(token: string) {
    if (!PUBLIC_TOKEN_RE.test(token)) throw new NotFoundException();
    const charge = await this.prisma.subscriptionCharge.findUnique({
      where: { publicToken: token },
      include: { tenant: { select: { name: true } } },
    });
    if (!charge) throw new NotFoundException();

    const now = new Date();
    const lapsed =
      charge.status === 'pending' &&
      !!charge.expiresAt &&
      charge.expiresAt < now;
    const status = lapsed ? 'expired' : charge.status;
    const payable = status === 'pending' || status === 'failed';

    // Medios manuales (Bre-B, Nequi, transferencia) solo si se puede pagar: en
    // un cobro pagado o cancelado no tiene sentido mostrar a dónde transferir.
    const methods = payable
      ? await this.prisma.platformPaymentMethod.findMany({
          where: {
            isActive: true,
            kind: { in: ['breb', 'nequi', 'bank_transfer'] },
          },
          orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
        })
      : [];

    return {
      number: charge.reference,
      businessName: charge.tenant.name,
      plan: charge.plan,
      termMonths: charge.termMonths,
      periodStart: charge.periodStart,
      periodEnd: charge.periodEnd,
      listAmount: charge.listAmount ?? charge.amount,
      discountAmount: charge.discountAmount,
      discountReason: charge.discountReason,
      amount: charge.amount,
      currency: charge.currency,
      status,
      issuedAt: charge.createdAt,
      expiresAt: charge.expiresAt,
      paidAt: charge.paidAt,
      // Tarjeta de crédito/débito, PSE y demás: todo va por el checkout.
      checkoutUrl: payable && charge.checkoutUrl ? charge.checkoutUrl : null,
      paymentMethods: methods.map((m) => ({
        kind: m.kind,
        label: m.label,
        holder: m.holder,
        reference: m.reference,
        bank: m.bank,
        accountType: m.accountType,
        instructions: m.instructions,
        qrImageUrl: m.qrImageUrl,
      })),
    };
  }

  async cancel(chargeId: string) {
    const charge = await this.loadCharge(chargeId);
    if (charge.status === 'paid') {
      throw new BadRequestException('Un cobro pagado no se cancela');
    }
    const canceled = await this.prisma.subscriptionCharge.update({
      where: { id: chargeId },
      data: { status: 'canceled', statusDetail: 'Cancelado a mano' },
    });
    // El código que llevaba vuelve a quedar disponible para esta cuenta.
    await this.promos.release(chargeId);
    return canceled;
  }

  /**
   * Pago que llegó por fuera de la pasarela (Bre-B, transferencia, efectivo)
   * contra un cobro ya emitido. Crea el pago con el MISMO monto, lista,
   * descuento, motivo y periodo del cobro: lo que se le mostró al cliente en la
   * cuenta de cobro es lo que queda en libros y en el comprobante.
   *
   * Sirve también para un cobro de Wompi que el cliente terminó pagando por
   * transferencia. Sin comisión: no pasó por la pasarela.
   */
  async registerManual(
    chargeId: string,
    input: {
      paidAt?: string;
      method?: string;
      reference?: string;
      note?: string;
    },
    actorUserId: string,
  ) {
    const charge = await this.loadCharge(chargeId);
    if (charge.groupChargeId) {
      throw new BadRequestException(
        'Este cobro es parte de un combo: registra el pago desde el combo.',
      );
    }
    if (charge.status === 'paid')
      throw new BadRequestException('Este cobro ya está pagado');
    if (charge.status === 'canceled')
      throw new BadRequestException('Este cobro está cancelado');

    // Claim atómico: dos clics (o el webhook justo a la vez) no pagan dos veces.
    const claimed = await this.prisma.subscriptionCharge.updateMany({
      where: { id: chargeId, status: { notIn: ['paid', 'canceled'] } },
      data: { status: 'paid' },
    });
    if (claimed.count === 0) {
      throw new BadRequestException('Otro usuario ya registró este pago');
    }

    const method = input.method?.trim() || 'bank_transfer';
    try {
      const payment = await this.platform.createPayment(
        charge.tenantId,
        {
          amount: charge.amount,
          officialPrice: charge.listAmount ?? charge.amount,
          discountApplied: charge.discountAmount,
          discountReason: charge.discountReason ?? undefined,
          currency: 'COP',
          periodStart: calendarDayCO(charge.periodStart),
          periodEnd: calendarDayCO(charge.periodEnd),
          // Un día suelto ('2026-12-18') lo ancla createPayment al día de
          // Colombia; `new Date()` aquí lo correría al día anterior.
          paidAt: input.paidAt ?? new Date().toISOString(),
          method,
          reference: input.reference?.trim() || charge.reference,
          note:
            input.note?.trim() ||
            `Cuenta de cobro ${charge.reference} · pago manual`,
          extendPeriod: true,
        },
        actorUserId,
      );
      await this.prisma.subscriptionCharge.update({
        where: { id: chargeId },
        data: {
          statusDetail: null,
          paidAt: new Date(payment.paidAt),
          paymentMethodType: method,
          paymentId: payment.id,
        },
      });
      await this.promos.markRedeemed(
        chargeId,
        payment.id,
        new Date(payment.paidAt),
      );
    } catch (err) {
      // Si el pago no se pudo crear, el cobro vuelve a quedar pendiente: no
      // puede quedar "pagado" sin un pago detrás.
      await this.prisma.subscriptionCharge.update({
        where: { id: chargeId },
        data: { status: charge.status },
      });
      throw err;
    }
    return this.loadCharge(chargeId);
  }

  /**
   * Le pregunta a Wompi por este cobro. Es la red de seguridad cuando el
   * webhook no llegó: sin esto, un pago real podría quedarse invisible porque
   * el servidor estaba caído justo en ese minuto.
   */
  async verify(
    chargeId: string,
  ): Promise<SettleResult & { charge: SubscriptionCharge }> {
    const charge = await this.loadCharge(chargeId);
    if (charge.provider === 'manual' && !charge.providerTxId) {
      return {
        outcome: 'pending',
        detail:
          'Es un cobro por Bre-B o transferencia: cuando llegue la plata, usa "Registrar pago".',
        charge,
      };
    }

    const tx = charge.providerTxId
      ? await this.wompi.getTransaction(charge.providerTxId)
      : await this.wompi.findTransactionByReference(charge.reference);

    await this.prisma.subscriptionCharge.update({
      where: { id: chargeId },
      data: { lastCheckedAt: new Date() },
    });

    if (!tx) {
      return {
        outcome: 'pending',
        detail: 'Wompi no tiene ninguna transacción para esta referencia',
        charge: await this.loadCharge(chargeId),
      };
    }

    const result = await this.settle(charge, tx);
    return { ...result, charge: await this.loadCharge(chargeId) };
  }

  // ─── Webhook ────────────────────────────────────────────────────────────────

  /**
   * Procesa un evento de Wompi. Siempre deja rastro en `gateway_events`,
   * incluso cuando lo rechaza: un evento con firma inválida es justo lo que uno
   * quiere poder mirar después.
   *
   * Nunca lanza: el controller responde 200 pase lo que pase, porque un 500 le
   * hace a Wompi reintentar durante 24 h un evento que ya está registrado.
   */
  async handleEvent(
    event: WompiEvent,
    headerChecksum?: string,
  ): Promise<SettleResult> {
    const tx = readTransaction(event.data);
    const base = {
      eventType: event.event ?? null,
      transactionId: tx.id,
      reference: tx.reference,
      status: tx.status,
      environment: event.environment ?? null,
      payload: event as unknown as Prisma.InputJsonValue,
    };

    const log = async (
      result: SettleResult,
      checksumOk: boolean,
    ): Promise<SettleResult> => {
      await this.prisma.gatewayEvent.create({
        data: {
          ...base,
          checksumOk,
          handled: result.outcome === 'paid',
          outcome: result.outcome,
          chargeId: result.chargeId ?? null,
        },
      });
      return result;
    };

    try {
      const row = await this.settings.get();
      if (!row.eventsSecret) {
        return log(
          { outcome: 'not_configured', detail: 'Sin secreto de eventos' },
          false,
        );
      }

      // El header y el cuerpo traen el mismo checksum; si vienen distintos,
      // alguien está jugando.
      const bodyChecksum = event.signature?.checksum;
      if (headerChecksum && bodyChecksum && headerChecksum !== bodyChecksum) {
        return log(
          {
            outcome: 'bad_checksum',
            detail: 'El header no coincide con el cuerpo',
          },
          false,
        );
      }
      if (!checksumMatches(event, row.eventsSecret)) {
        return log(
          { outcome: 'bad_checksum', detail: 'Firma inválida' },
          false,
        );
      }

      // Un evento de sandbox no puede mover la contabilidad de producción.
      const expected = row.environment === 'prod' ? 'prod' : 'test';
      if (event.environment && event.environment !== expected) {
        return log(
          {
            outcome: 'wrong_environment',
            detail: `Evento de '${event.environment}' con la pasarela en '${expected}'`,
          },
          true,
        );
      }

      if (!tx.reference) {
        return log(
          {
            outcome: 'unknown_reference',
            detail: 'El evento no trae referencia',
          },
          true,
        );
      }

      const charge = await this.prisma.subscriptionCharge.findUnique({
        where: { reference: tx.reference },
      });
      if (!charge) {
        // ¿Es el link de un combo? Esos viven en billing_group_charges.
        const confirmedGroupTx = tx.id
          ? await this.wompi.getTransaction(tx.id)
          : null;
        const groupResult = await this.groupCharges.settleByReference(
          tx.reference,
          confirmedGroupTx ?? tx,
        );
        if (groupResult) return log(groupResult, true);
        return log(
          {
            outcome: 'unknown_reference',
            detail: `No hay cobro con la referencia ${tx.reference}`,
          },
          true,
        );
      }

      // El evento solo dice "mira esto". Lo que se cree es el API.
      const confirmed = tx.id ? await this.wompi.getTransaction(tx.id) : null;
      const result = await this.settle(charge, confirmed ?? tx);
      return log(result, true);
    } catch (err) {
      const detail = (err as Error).message;
      this.logger.error(`Webhook de Wompi falló: ${detail}`);
      return log({ outcome: 'error', detail }, true);
    }
  }

  async listEvents(limit = 25) {
    const events = await this.prisma.gatewayEvent.findMany({
      orderBy: { receivedAt: 'desc' },
      take: Math.min(limit, 100),
    });
    return { events };
  }

  // ─── Conciliación ───────────────────────────────────────────────────────────

  /**
   * Convierte una transacción aprobada en un pago real. Idempotente por dos
   * vías: el claim atómico sobre `providerTxId` y el único de esa columna.
   */
  private async settle(
    charge: SubscriptionCharge,
    tx: WompiTransactionView,
  ): Promise<SettleResult> {
    if (charge.status === 'paid') {
      return {
        outcome: 'duplicate',
        detail: 'El cobro ya estaba conciliado',
        chargeId: charge.id,
      };
    }

    if (tx.status !== 'APPROVED') {
      const failed = ['DECLINED', 'ERROR', 'VOIDED'].includes(tx.status ?? '');
      await this.prisma.subscriptionCharge.update({
        where: { id: charge.id },
        data: {
          status: failed ? 'failed' : charge.status,
          statusDetail: `Wompi: ${tx.status ?? 'sin estado'}`,
          providerTxId: charge.providerTxId ?? tx.id,
          paymentMethodType: tx.paymentMethodType,
        },
      });
      return {
        outcome: 'not_approved',
        detail: `La transacción está en ${tx.status ?? 'estado desconocido'}`,
        chargeId: charge.id,
      };
    }

    // Que la transacción esté aprobada no significa que sea por lo que se pidió.
    const expectedCents = copToCents(charge.amount);
    if (tx.amountInCents !== null && tx.amountInCents !== expectedCents) {
      await this.prisma.subscriptionCharge.update({
        where: { id: charge.id },
        data: {
          statusDetail: `Monto distinto: Wompi cobró ${tx.amountInCents / 100} y el cobro era ${charge.amount}`,
          providerTxId: charge.providerTxId ?? tx.id,
        },
      });
      return {
        outcome: 'amount_mismatch',
        detail: 'El monto aprobado no coincide con el del cobro',
        chargeId: charge.id,
      };
    }

    // Claim atómico: el primero que escriba `providerTxId` se queda el cobro.
    // Dos webhooks simultáneos (Wompi reintenta) no pueden pagar dos veces.
    if (!charge.providerTxId && tx.id) {
      const claimed = await this.prisma.subscriptionCharge.updateMany({
        where: { id: charge.id, providerTxId: null },
        data: { providerTxId: tx.id },
      });
      if (claimed.count === 0) {
        return {
          outcome: 'duplicate',
          detail: 'Otro aviso tomó este cobro primero',
          chargeId: charge.id,
        };
      }
    }

    const paidAt = tx.finalizedAt ? new Date(tx.finalizedAt) : new Date();

    // El costo depende del medio con el que pagaron: un datáfono no cuesta lo
    // mismo que el link. Se resuelve con la tarifa vigente A LA FECHA del pago.
    const feeMethod = toFeeMethod(tx.paymentMethodType);
    const rate = await this.rates.rateAt(feeMethod, paidAt);
    const quote = quoteFee({ amountCOP: charge.amount, rate });

    const payment = await this.platform.createPayment(
      charge.tenantId,
      {
        amount: charge.amount,
        officialPrice: charge.listAmount ?? charge.amount,
        discountApplied: charge.discountAmount,
        discountReason: charge.discountReason ?? undefined,
        currency: 'COP',
        periodStart: calendarDayCO(charge.periodStart),
        periodEnd: calendarDayCO(charge.periodEnd),
        paidAt: paidAt.toISOString(),
        method: 'card',
        reference: tx.id ?? charge.reference,
        note: `Cobro ${charge.reference} · ${tx.paymentMethodType ?? 'pasarela'}`,
        extendPeriod: true,
      },
      WEBHOOK_ACTOR,
    );

    await this.prisma.subscriptionCharge.update({
      where: { id: charge.id },
      data: {
        status: 'paid',
        statusDetail: null,
        paidAt,
        paymentMethodType: tx.paymentMethodType,
        feeMethod,
        gatewayFee: quote.totalCost,
        withheld: quote.totalWithheld,
        netSettled: quote.deposited,
        expectedSettlementAt: addBusinessDays(paidAt, rate.settlementDays),
        paymentId: payment.id,
      },
    });
    await this.promos.markRedeemed(charge.id, payment.id, paidAt);

    // Solo la COMISIÓN se registra como gasto. Las retenciones bajan el
    // depósito pero son anticipo de impuestos: se cruzan en la declaración, así
    // que meterlas aquí haría ver la pasarela el doble de cara. Ver §4 del plan.
    if (quote.totalCost > 0) {
      await this.prisma.platformExpense.create({
        data: {
          category: 'fees',
          concept: `Comisión pasarela · ${charge.reference}`,
          vendor: 'Wompi',
          amount: quote.totalCost,
          currency: 'COP',
          kind: 'one_time',
          incurredAt: paidAt,
          note: `Transacción ${tx.id ?? 's/n'} · ${tx.paymentMethodType ?? ''}`.trim(),
          createdByUserId: WEBHOOK_ACTOR,
        },
      });
    }

    return {
      outcome: 'paid',
      detail: `Pago registrado por ${charge.amount} COP`,
      chargeId: charge.id,
    };
  }

  private async loadCharge(id: string): Promise<SubscriptionCharge> {
    const charge = await this.prisma.subscriptionCharge.findUnique({
      where: { id },
    });
    if (!charge) throw new NotFoundException(`Cobro ${id} no existe`);
    return charge;
  }
}
