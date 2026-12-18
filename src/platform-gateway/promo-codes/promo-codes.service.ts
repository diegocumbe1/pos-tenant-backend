import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, PromoCode } from '@prisma/client';
import { dayEndCO, dayStartCO } from '../../common/date.util';
import { PrismaService } from '../../prisma/prisma.service';
import { CreatePromoCodeDto, UpdatePromoCodeDto } from './promo-codes.dto';
import {
  applyPromoPercent,
  checkPromo,
  normalizePromoCode,
  PROMO_CODE_RE,
  promoReason,
} from './promo-rules';

/** Lo que cobra la tabla para ese término (ChargesService.quote). */
export interface PromoQuoteBase {
  listAmount: number;
  /** Lo que se cobraría sin código: ya trae anticipo y precio pactado. */
  amount: number;
}

export interface PromoEvaluation {
  promo: PromoCode;
  code: string;
  percentBps: number;
  listAmount: number;
  baseAmount: number;
  discount: number;
  amount: number;
  reason: string;
}

type Tx = Prisma.TransactionClient;

/** Un cobro sigue vivo si aún se puede pagar. */
const chargeAlive = (
  c: { status: string; expiresAt: Date | null },
  now: Date,
) =>
  (c.status === 'pending' || c.status === 'failed') &&
  (!c.expiresAt || c.expiresAt > now);

@Injectable()
export class PromoCodesService {
  constructor(private readonly prisma: PrismaService) {}

  // ─── Administración ─────────────────────────────────────────────────────────

  async list() {
    const [codes, stats] = await Promise.all([
      this.prisma.promoCode.findMany({ orderBy: { createdAt: 'desc' } }),
      this.prisma.promoRedemption.groupBy({
        by: ['promoCodeId', 'status'],
        _count: { _all: true },
        _sum: { discountAmount: true, amount: true },
      }),
    ]);
    return codes.map((c) => {
      const mine = stats.filter((s) => s.promoCodeId === c.id);
      const pick = (status: string) => mine.find((s) => s.status === status);
      const redeemed = pick('redeemed');
      const reserved = pick('reserved');
      return {
        ...c,
        usage: {
          redeemed: redeemed?._count._all ?? 0,
          reserved: reserved?._count._all ?? 0,
          // Solo lo pagado: lo reservado aún no es plata que se dejó de cobrar.
          discountGiven: redeemed?._sum.discountAmount ?? 0,
          revenue: redeemed?._sum.amount ?? 0,
        },
      };
    });
  }

  async create(dto: CreatePromoCodeDto, actorUserId: string) {
    const code = normalizePromoCode(dto.code);
    if (!PROMO_CODE_RE.test(code)) {
      throw new BadRequestException(
        'El código debe tener de 3 a 32 letras o números (sin espacios).',
      );
    }
    const percentBps = Math.round(dto.percent * 100);
    if (percentBps < 1 || percentBps > 9_900) {
      throw new BadRequestException('El descuento va de 0,01% a 99%.');
    }
    const validFrom = dto.validFrom ? dayStartCO(dto.validFrom) : null;
    const validUntil = dto.validUntil ? dayEndCO(dto.validUntil) : null;
    if (validFrom && validUntil && validUntil < validFrom) {
      throw new BadRequestException('La vigencia termina antes de empezar.');
    }
    try {
      return await this.prisma.promoCode.create({
        data: {
          code,
          description: dto.description?.trim() || null,
          campaign: dto.campaign?.trim() || null,
          percentBps,
          newCustomersOnly: dto.newCustomersOnly ?? true,
          termMonths: dto.termMonths ?? [],
          plans: dto.plans ?? [],
          verticals: dto.verticals ?? [],
          validFrom,
          validUntil,
          maxRedemptions: dto.maxRedemptions ?? null,
          createdBy: actorUserId,
        },
      });
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        throw new ConflictException(`Ya existe el código ${code}.`);
      }
      throw err;
    }
  }

  /**
   * Solo lo que no cambia lo ya cobrado: pausar, vigencia, tope y textos. El
   * código y el % no se editan (lo emitido quedaría con otro motivo): para otro
   * descuento se crea otro código.
   */
  async update(id: string, dto: UpdatePromoCodeDto) {
    await this.load(id);
    const data: Prisma.PromoCodeUpdateInput = {};
    if (dto.active !== undefined) data.active = dto.active;
    if (dto.description !== undefined)
      data.description = dto.description?.trim() || null;
    if (dto.campaign !== undefined)
      data.campaign = dto.campaign?.trim() || null;
    if (dto.validUntil !== undefined)
      data.validUntil = dto.validUntil ? dayEndCO(dto.validUntil) : null;
    if (dto.maxRedemptions !== undefined)
      data.maxRedemptions = dto.maxRedemptions;
    return this.prisma.promoCode.update({ where: { id }, data });
  }

  async redemptions(id: string) {
    await this.load(id);
    const rows = await this.prisma.promoRedemption.findMany({
      where: { promoCodeId: id },
      orderBy: { createdAt: 'desc' },
    });
    const tenants = await this.prisma.tenant.findMany({
      where: { id: { in: [...new Set(rows.map((r) => r.tenantId))] } },
      select: { id: true, name: true },
    });
    const name = new Map(tenants.map((t) => [t.id, t.name]));
    return rows.map((r) => ({
      ...r,
      tenantName: name.get(r.tenantId) ?? null,
    }));
  }

  // ─── Aplicar a un cobro ─────────────────────────────────────────────────────

  /**
   * ¿Aplica el código a esta cuenta y este término? Si aplica, devuelve el
   * cálculo; si no, lanza con el motivo. Lo usan la vista previa y la emisión.
   */
  async evaluate(
    tenantId: string,
    rawCode: string,
    termMonths: number,
    base: PromoQuoteBase,
    now = new Date(),
  ): Promise<PromoEvaluation> {
    const code = normalizePromoCode(rawCode);
    const promo = await this.prisma.promoCode.findUnique({ where: { code } });
    if (!promo)
      throw new NotFoundException(`El código ${code || rawCode} no existe.`);

    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { plan: true, vertical: { select: { code: true } } },
    });
    if (!tenant) throw new NotFoundException('La cuenta no existe.');

    await this.dropStaleReservation(promo.id, tenantId, now);

    const [hasPaid, usedCount, usedByTenant] = await Promise.all([
      this.prisma.subscriptionPayment.count({
        where: { tenantId, countsAsRevenue: true },
      }),
      this.prisma.promoRedemption.count({ where: { promoCodeId: promo.id } }),
      this.prisma.promoRedemption.count({
        where: { promoCodeId: promo.id, tenantId },
      }),
    ]);

    const check = checkPromo(
      { ...promo, code },
      {
        now,
        termMonths,
        plan: tenant.plan,
        verticalCode: tenant.vertical?.code ?? null,
        hasPaidBefore: hasPaid > 0,
        usedCount,
        usedByTenant: usedByTenant > 0,
      },
    );
    if (!check.ok) throw new BadRequestException(check.reason);

    const { discount, amount } = applyPromoPercent(
      base.amount,
      promo.percentBps,
    );
    return {
      promo,
      code,
      percentBps: promo.percentBps,
      listAmount: base.listAmount,
      baseAmount: base.amount,
      discount,
      amount,
      reason: promoReason(code, promo.percentBps),
    };
  }

  /** Reserva el código para el cobro recién creado (misma transacción). */
  async reserve(
    tx: Tx,
    evaluation: PromoEvaluation,
    tenantId: string,
    chargeId: string,
    actorUserId: string,
  ) {
    try {
      await tx.promoRedemption.create({
        data: {
          promoCodeId: evaluation.promo.id,
          tenantId,
          chargeId,
          listAmount: evaluation.listAmount,
          baseAmount: evaluation.baseAmount,
          discountAmount: evaluation.discount,
          amount: evaluation.amount,
          createdBy: actorUserId,
        },
      });
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        throw new ConflictException(
          `Esta cuenta ya usó el código ${evaluation.code}.`,
        );
      }
      throw err;
    }
  }

  /** El cobro se pagó: el uso queda firme. Sin código, no hace nada. */
  async markRedeemed(chargeId: string, paymentId: string, paidAt: Date) {
    await this.prisma.promoRedemption.updateMany({
      where: { chargeId, status: 'reserved' },
      data: { status: 'redeemed', paymentId, redeemedAt: paidAt },
    });
  }

  /** El cobro se canceló: el negocio puede volver a usar el código. */
  async release(chargeId: string) {
    await this.prisma.promoRedemption.deleteMany({
      where: { chargeId, status: 'reserved' },
    });
  }

  /**
   * Una reserva cuyo cobro ya no se puede pagar (vencido, cancelado o
   * borrado) no debe impedirle a la cuenta usar el código en un cobro nuevo.
   */
  private async dropStaleReservation(
    promoCodeId: string,
    tenantId: string,
    now: Date,
  ) {
    const held = await this.prisma.promoRedemption.findUnique({
      where: { promoCodeId_tenantId: { promoCodeId, tenantId } },
    });
    if (!held || held.status !== 'reserved') return;
    const charge = held.chargeId
      ? await this.prisma.subscriptionCharge.findUnique({
          where: { id: held.chargeId },
          select: { status: true, expiresAt: true },
        })
      : null;
    if (!charge || !chargeAlive(charge, now)) {
      await this.prisma.promoRedemption.deleteMany({
        where: { id: held.id, status: 'reserved' },
      });
    }
  }

  private async load(id: string) {
    const promo = await this.prisma.promoCode.findUnique({ where: { id } });
    if (!promo) throw new NotFoundException('El código no existe.');
    return promo;
  }
}
