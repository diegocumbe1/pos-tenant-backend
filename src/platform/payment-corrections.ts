import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { calendarDayCO, dayEndCO, dayStartCO } from '../common/date.util';
import { PLATFORM_SUBSCRIPTION_SOURCE } from '../finance/platform-subscription-period';
import { CorrectPaymentDto, VoidPaymentDto } from './dto/platform.dto';
import { addDays, GRACE_DAYS } from './platform.constants';

/**
 * Corregir o anular un pago de suscripción ya registrado.
 *
 * Anular BORRA la fila en vez de marcarla: ingresos, MRR, comisiones, códigos y
 * el portal del cliente suman `subscription_payments` sin filtro de estado, y un
 * pago marcado que una sola de esas consultas olvidara filtrar seguiría contando
 * como plata. El rastro (fila completa + motivo) queda en `platform_audit_logs`,
 * escrito en la MISMA transacción: si no hay auditoría, no hay anulación.
 */

type Tx = Prisma.TransactionClient;

interface PeriodPayment {
  periodStart: Date;
  periodEnd: Date;
  extendsPeriod: boolean;
  balanceAfter: number | null;
  nextDueAt: Date | null;
}

interface CurrentPeriod {
  currentPeriodStart: Date;
  currentPeriodEnd: Date;
  createdAt: Date;
}

/**
 * Fechas de la suscripción cuando la vigencia debe quedar en `day` (AAAA-MM-DD).
 * Si el fin no cambia, solo se ajusta el inicio: el próximo pago pudo haberse
 * movido a mano y no hay razón para pisarlo.
 */
export function subscriptionPeriodFor(
  day: string,
  sub: CurrentPeriod,
  payments: PeriodPayment[],
) {
  const end = dayEndCO(day);
  // El pago que explica esta vigencia: el que termina justo ese día.
  const governing = payments
    .filter((p) => p.extendsPeriod && calendarDayCO(p.periodEnd) === day)
    .sort((a, b) => b.periodStart.getTime() - a.periodStart.getTime())[0];

  let start = governing?.periodStart ?? sub.currentPeriodStart;
  // Sin pago detrás, el inicio guardado puede ser el del pago anulado.
  if (start >= end) start = sub.createdAt < end ? sub.createdAt : end;

  if (calendarDayCO(sub.currentPeriodEnd) === day) {
    return { currentPeriodStart: start };
  }

  const openInstallment =
    governing?.nextDueAt && (governing.balanceAfter ?? 0) > 0
      ? governing.nextDueAt
      : null;
  return {
    currentPeriodStart: start,
    currentPeriodEnd: end,
    nextPaymentDueAt: openInstallment ?? end,
    graceEndsAt: addDays(
      openInstallment && openInstallment < end ? openInstallment : end,
      GRACE_DAYS,
    ),
  };
}

const toJson = (value: unknown) =>
  JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;

@Injectable()
export class PaymentCorrectionsService {
  constructor(private readonly prisma: PrismaService) {}

  /** Cuenta de cobro de cada pago, para que la consola diga a cuál está unido. */
  async chargesByPayment(tenantId: string) {
    const charges = await this.prisma.subscriptionCharge.findMany({
      where: { tenantId, paymentId: { not: null } },
      select: {
        paymentId: true,
        reference: true,
        providerTxId: true,
        groupChargeId: true,
      },
    });
    return new Map(
      charges.map((c) => [
        c.paymentId as string,
        {
          reference: c.reference,
          viaGateway: !!c.providerTxId,
          inCombo: !!c.groupChargeId,
        },
      ]),
    );
  }

  async correct(
    tenantId: string,
    paymentId: string,
    dto: CorrectPaymentDto,
    actorUserId: string,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const { payment, charge } = await this.load(tx, tenantId, paymentId);

      const periodStart = dto.periodStart
        ? dayStartCO(dto.periodStart)
        : payment.periodStart;
      const periodEnd = dto.periodEnd
        ? dayEndCO(dto.periodEnd)
        : payment.periodEnd;
      if (periodEnd <= periodStart) {
        throw new BadRequestException(
          'El periodo debe terminar después de empezar.',
        );
      }

      const amountChanged =
        dto.amount !== undefined && dto.amount !== payment.amount;
      if (amountChanged && (charge || payment.installmentGroupId)) {
        throw new BadRequestException(
          charge
            ? 'El monto viene de una cuenta de cobro: anula el pago y genera otra.'
            : 'El monto de una cuota mueve el saldo del plan: anúlala y regístrala de nuevo.',
        );
      }
      if (amountChanged && payment.kind !== 'payment') {
        throw new BadRequestException('Una cortesía no tiene monto cobrado.');
      }
      const amount = dto.amount ?? payment.amount;

      const updated = await tx.subscriptionPayment.update({
        where: { id: paymentId },
        data: {
          periodStart,
          periodEnd,
          // Mediodía de Colombia: el día (y el mes de caja) no se corre.
          paidAt: dto.paidAt
            ? new Date(dayStartCO(dto.paidAt).getTime() + 12 * 60 * 60 * 1000)
            : undefined,
          method: dto.method,
          reference:
            dto.reference === undefined
              ? undefined
              : dto.reference.trim() || null,
          note: dto.note === undefined ? undefined : dto.note.trim() || null,
          ...(amountChanged
            ? {
                amount,
                discountApplied: Math.max(
                  0,
                  (payment.officialPrice ?? amount) - amount,
                ),
                netCOP:
                  payment.netCOP === null
                    ? undefined
                    : Math.max(
                        0,
                        amount -
                          (payment.feeCOP ?? 0) -
                          (payment.withholdingCOP ?? 0),
                      ),
              }
            : {}),
          // La próxima cuota vencía "al terminar lo pagado": sigue a ese fin.
          nextDueAt:
            payment.nextDueAt?.getTime() === payment.periodEnd.getTime()
              ? periodEnd
              : undefined,
        },
      });

      if (charge) {
        await tx.subscriptionCharge.update({
          where: { id: charge.id },
          data: {
            periodStart,
            periodEnd,
            paidAt: dto.paidAt ? updated.paidAt : undefined,
          },
        });
      }

      const period = await this.applyPeriod(tx, tenantId, dto.currentPeriodEnd);
      await this.audit(
        tx,
        actorUserId,
        'subscription.payment.correct',
        tenantId,
        { ...payment, ...period.before },
        { ...updated, ...period.after, correctionReason: dto.reason.trim() },
      );
      return {
        id: paymentId,
        tenantExpenseRegistered: await this.tenantExpense(
          tx,
          tenantId,
          paymentId,
        ),
      };
    });
  }

  async void(
    tenantId: string,
    paymentId: string,
    dto: VoidPaymentDto,
    actorUserId: string,
  ) {
    const reason = dto.reason.trim();
    return this.prisma.$transaction(async (tx) => {
      const { payment, charge } = await this.load(tx, tenantId, paymentId);

      if (charge?.providerTxId) {
        throw new BadRequestException(
          'Este pago entró por la pasarela: la plata sí llegó. Devuélvela desde Wompi; aquí solo puedes corregir sus fechas.',
        );
      }
      if (charge?.groupChargeId) {
        throw new BadRequestException(
          'Este pago es parte de un combo y no se puede anular suelto. Corrige sus fechas si están mal.',
        );
      }
      if (payment.installmentGroupId && payment.installmentNo) {
        const later = await tx.subscriptionPayment.count({
          where: {
            tenantId,
            installmentGroupId: payment.installmentGroupId,
            installmentNo: { gt: payment.installmentNo },
          },
        });
        if (later > 0) {
          throw new BadRequestException(
            'Hay cuotas posteriores de este plan: anula primero la última.',
          );
        }
      }

      const deleted = await tx.subscriptionPayment.deleteMany({
        where: { id: paymentId, tenantId },
      });
      if (deleted.count === 0) {
        throw new ConflictException('Este pago ya había sido anulado.');
      }

      if (charge) {
        // No puede quedar "pagada" sin un pago detrás. Y el código vuelve a
        // estar disponible, igual que al cancelar la cuenta de cobro.
        await tx.subscriptionCharge.update({
          where: { id: charge.id },
          data: {
            status: 'canceled',
            statusDetail: `Pago anulado: ${reason}`.slice(0, 500),
            paidAt: null,
            paymentId: null,
          },
        });
        await tx.promoRedemption.deleteMany({ where: { chargeId: charge.id } });
      }

      const period = await this.applyPeriod(tx, tenantId, dto.currentPeriodEnd);
      await this.audit(
        tx,
        actorUserId,
        'subscription.payment.void',
        tenantId,
        {
          ...payment,
          ...period.before,
          ...(charge ? { chargeReference: charge.reference } : {}),
        },
        { ...period.after, voidReason: reason },
      );
      return {
        id: paymentId,
        tenantExpenseRegistered: await this.tenantExpense(
          tx,
          tenantId,
          paymentId,
        ),
      };
    });
  }

  private async load(tx: Tx, tenantId: string, paymentId: string) {
    const [payment, charge] = await Promise.all([
      tx.subscriptionPayment.findFirst({ where: { id: paymentId, tenantId } }),
      tx.subscriptionCharge.findFirst({ where: { paymentId, tenantId } }),
    ]);
    if (!payment) throw new NotFoundException('Pago no encontrado');
    return { payment, charge };
  }

  /** Mueve la vigencia al día pedido. El estado de la cuenta no se toca. */
  private async applyPeriod(tx: Tx, tenantId: string, day?: string) {
    const sub = day
      ? await tx.subscription.findUnique({ where: { tenantId } })
      : null;
    if (!day || !sub) return { before: {}, after: {} };
    const payments = await tx.subscriptionPayment.findMany({
      where: { tenantId },
      select: {
        periodStart: true,
        periodEnd: true,
        extendsPeriod: true,
        balanceAfter: true,
        nextDueAt: true,
      },
    });
    const updated = await tx.subscription.update({
      where: { tenantId },
      data: subscriptionPeriodFor(day, sub, payments),
    });
    return {
      before: { currentPeriodEnd: sub.currentPeriodEnd },
      after: { currentPeriodEnd: updated.currentPeriodEnd },
    };
  }

  /**
   * ¿El dueño ya registró este pago como gasto en SUS finanzas? No se toca (los
   * libros del negocio son del negocio), pero el admin debe saberlo para avisar.
   */
  private async tenantExpense(tx: Tx, tenantId: string, paymentId: string) {
    const count = await tx.expense.count({
      where: {
        tenantId,
        sourceType: PLATFORM_SUBSCRIPTION_SOURCE,
        sourceId: paymentId,
      },
    });
    return count > 0;
  }

  private async audit(
    tx: Tx,
    actorUserId: string,
    action: string,
    tenantId: string,
    before: unknown,
    after: unknown,
  ) {
    await tx.platformAuditLog.create({
      data: {
        actorUserId,
        action,
        targetType: 'subscription',
        targetId: tenantId,
        before: toJson(before),
        after: toJson(after),
      },
    });
  }
}
