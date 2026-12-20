import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import {
  CashMovementType,
  ClaimSeverity,
  OrderClaim,
  OrderEvent,
  Prisma,
} from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { TenantContext } from '../../../auth/types/tenant-context.interface';
import { dayEndCO } from '../../../common/date.util';
import {
  businessDayEnd,
  businessDayStart,
} from '../../../finance/closing-window';
import { withCurrentNames } from './current-names';
import { paymentNoteOf } from './payment-notes';
import { buildAttention } from './service-attention';
import { buildWaiterRanking } from './waiter-ranking';
import { OrderEventsService } from '../order-events/order-events.service';
import { isServiceSplit, serviceTotalCOP } from '../orders/service-payment';
import { moveDayError, saleDayOf } from './sale-day';
import { computeTimings } from './sales-timings';
import { CreateClaimDto } from './dto/create-claim.dto';

const SALE_INCLUDE = {
  items: true,
  table: {
    select: { code: true, areaId: true, area: { select: { name: true } } },
  },
  waiter: { select: { name: true } },
  paymentSplits: { include: { contributions: true, items: true } },
  events: true,
  claims: true,
} as const;

type SaleOrder = Prisma.OrderGetPayload<{ include: typeof SALE_INCLUDE }>;


@Injectable()
export class SalesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly orderEvents: OrderEventsService,
  ) {}

  async list(ctx: TenantContext, from?: string, to?: string, terminalId?: string) {
    const orders = await this.prisma.order.findMany({
      where: this.rangeWhere(ctx, from, to, terminalId),
      include: SALE_INCLUDE,
      orderBy: { closedAt: 'desc' },
    });
    const [sessionByOrder, names] = await Promise.all([
      this.cashSessionByOrder(orders.map((o) => o.id)),
      this.currentNames(orders.flatMap((o) => o.events)),
    ]);
    return {
      sales: orders.map((o) =>
        this.toSaleRecord(
          { ...o, events: withCurrentNames(o.events, names) },
          sessionByOrder.get(o.id),
        ),
      ),
    };
  }

  /**
   * Ranking por mesero (solo el dueño): quién atiende y entrega más en el período.
   * Sale de la bitácora de cada venta cerrada; las anteriores al registro de actor se
   * cuentan aparte, no se reparten.
   */
  async waiterRanking(ctx: TenantContext, from?: string, to?: string) {
    if (!ctx.isRoot && ctx.roleCode !== 'OWNER') {
      throw new ForbiddenException('Solo el dueño ve el ranking por mesero.');
    }
    const orders = await this.prisma.order.findMany({
      where: this.rangeWhere(ctx, from, to),
      select: {
        id: true,
        totalCOP: true,
        paymentSplits: {
          select: {
            totalCOP: true,
            contributions: { select: { method: true } },
          },
        },
        events: {
          where: {
            type: {
              in: [
                'OPENED', 'ITEM_ADDED', 'ITEM_UPDATED', 'SENT_TO_KITCHEN',
                'SERVED', 'ITEM_SERVED', 'PAYMENT_REGISTERED', 'CLOSED',
              ],
            },
          },
          select: {
            type: true, ticketId: true, metadata: true,
            actorId: true, actorName: true, actorRole: true,
          },
        },
      },
    });
    const names = await this.currentNames(orders.flatMap((o) => o.events));
    // Atender un servicio cuenta como mesa atendida, pero no como venta.
    return buildWaiterRanking(
      orders.map((o) => ({
        ...o,
        events: withCurrentNames(o.events, names),
        totalCOP: (o.totalCOP ?? 0) - serviceTotalCOP(o.paymentSplits),
      })),
    );
  }

  /**
   * Notas que se escribieron al cobrar, para revisarlas en el cierre de caja.
   * `after` no se incluye (es el cierre anterior); `until` sí. Día o instante.
   */
  async paymentNotes(ctx: TenantContext, after?: string, until?: string) {
    const events = await this.prisma.orderEvent.findMany({
      where: {
        tenantId: ctx.tenantId,
        type: 'PAYMENT_REGISTERED',
        note: { not: null },
        order: { branchId: ctx.branchId, status: { in: ['OPEN', 'CLOSED'] } },
        at: {
          ...(after ? { gt: dayEndCO(after) } : {}),
          ...(until ? { lte: dayEndCO(until) } : {}),
        },
      },
      orderBy: { at: 'desc' },
      take: 200,
      select: {
        id: true, at: true, note: true, metadata: true,
        actorId: true, actorName: true,
        order: { select: { id: true, table: { select: { code: true } } } },
      },
    });
    const names = await this.currentNames(events);
    return {
      notes: withCurrentNames(events, names).flatMap((e) => {
        const note = paymentNoteOf(e);
        if (!note) return [];
        const meta = (e.metadata ?? {}) as {
          totalCOP?: number;
          contributions?: { method: string }[];
        };
        return [
          {
            id: e.id,
            orderId: e.order.id,
            tableCode: e.order.table?.code ?? null,
            at: e.at.toISOString(),
            note,
            totalCOP: meta.totalCOP ?? 0,
            methods: (meta.contributions ?? []).map((c) => c.method),
            by: e.actorName ?? null,
          },
        ];
      }),
    };
  }

  async daily(ctx: TenantContext, from?: string, to?: string) {
    const orders = await this.prisma.order.findMany({
      where: this.rangeWhere(ctx, from, to),
      include: { items: true, paymentSplits: { include: { contributions: true } } },
      orderBy: { closedAt: 'asc' },
    });

    const byDay = new Map<
      string,
      {
        businessDay: string;
        salesCount: number;
        serviceCount: number;
        itemsCount: number;
        totalCOP: number;
        byMethod: Map<string, { total: number; count: number }>;
      }
    >();

    for (const o of orders) {
      const day = saleDayOf({ closedAt: o.closedAt!, businessDay: o.businessDay });
      const entry =
        byDay.get(day) ??
        {
          businessDay: day,
          salesCount: 0,
          serviceCount: 0,
          itemsCount: 0,
          totalCOP: 0,
          byMethod: new Map<string, { total: number; count: number }>(),
        };
      const subtotal = o.items.reduce((s, i) => s + i.priceCOP * i.qty, 0);
      entry.salesCount += 1;
      if (o.paymentSplits.length > 0 && o.paymentSplits.every(isServiceSplit)) {
        entry.serviceCount += 1;
      }
      entry.itemsCount += o.items.reduce((s, i) => s + i.qty, 0);
      // Lo recaudado: el servicio se ve en `byMethod`, pero no suma.
      entry.totalCOP +=
        (o.totalCOP ?? subtotal) - serviceTotalCOP(o.paymentSplits);
      for (const split of o.paymentSplits) {
        for (const c of split.contributions) {
          const m = entry.byMethod.get(c.method) ?? { total: 0, count: 0 };
          m.total += c.amount;
          m.count += 1;
          entry.byMethod.set(c.method, m);
        }
      }
      byDay.set(day, entry);
    }

    // DailySalesSummary (Anexo A §A3): itemsCount + byMethod{method,total,count}.
    const summaries = [...byDay.values()].map((e) => ({
      businessDay: e.businessDay,
      salesCount: e.salesCount,
      serviceCount: e.serviceCount,
      itemsCount: e.itemsCount,
      totalCOP: e.totalCOP,
      byMethod: [...e.byMethod].map(([method, v]) => ({
        method,
        total: v.total,
        count: v.count,
      })),
    }));
    return { summaries };
  }

  async findOne(ctx: TenantContext, id: string) {
    const order = await this.prisma.order.findFirst({
      where: { id, tenantId: ctx.tenantId, branchId: ctx.branchId },
      include: SALE_INCLUDE,
    });
    if (!order) throw new NotFoundException(`Sale ${id} not found`);

    const sessionByOrder = await this.cashSessionByOrder([order.id]);
    const receipt = await this.prisma.receiptShare.findFirst({
      where: { tenantId: ctx.tenantId, orderId: order.id, splitId: null },
      orderBy: { createdAt: 'desc' },
    });

    const names = await this.currentNames(order.events);
    const record = this.toSaleRecord(
      { ...order, events: withCurrentNames(order.events, names) },
      sessionByOrder.get(order.id),
    );
    return {
      ...record,
      receiptDocument: receipt?.payload ?? null,
    };
  }

  /**
   * Cuenta una venta en otro día: la mesa del sábado que se cobró el domingo.
   * Cambia dónde aparece en Ventas y en el día por día de Caja. La hora del cobro
   * no se toca, así que ningún cierre de caja se descuadra.
   */
  async moveDay(ctx: TenantContext, id: string, day: string) {
    if (!ctx.isRoot && ctx.roleCode !== 'OWNER') {
      throw new ForbiddenException('Solo el dueño puede mover una venta de día.');
    }
    const order = await this.prisma.order.findFirst({
      where: {
        id,
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        status: 'CLOSED',
        closedAt: { not: null },
      },
      select: { closedAt: true, businessDay: true },
    });
    if (!order?.closedAt) {
      throw new NotFoundException('Esa venta no existe o fue anulada.');
    }
    const error = moveDayError(order.closedAt, day);
    if (error) throw new BadRequestException(error);

    const from = saleDayOf({
      closedAt: order.closedAt,
      businessDay: order.businessDay,
    });
    if (from !== day) {
      const own = saleDayOf({ closedAt: order.closedAt });
      await this.prisma.$transaction(async (tx) => {
        await tx.order.update({
          where: { id },
          data: { businessDay: day === own ? null : day },
        });
        await this.orderEvents.record(
          {
            tenantId: ctx.tenantId,
            orderId: id,
            actor: ctx,
            type: 'DAY_MOVED',
            note: `del ${from} al ${day}`,
            metadata: { from, to: day },
          },
          tx,
        );
      });
    }
    return this.findOne(ctx, id);
  }

  // POST /orders/:id/claims
  async addClaim(ctx: TenantContext, orderId: string, dto: CreateClaimDto) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, tenantId: ctx.tenantId, branchId: ctx.branchId },
      select: { id: true },
    });
    if (!order) throw new NotFoundException(`Order ${orderId} not found`);

    const severity = (dto.severity?.toUpperCase() ?? 'MEDIUM') as ClaimSeverity;
    const claim = await this.prisma.orderClaim.create({
      data: {
        tenantId: ctx.tenantId,
        orderId,
        description: dto.description,
        severity,
        byUserId: ctx.userId,
        byUserName: dto.byUserName ?? ctx.name,
      },
    });
    await this.orderEvents.record({
      tenantId: ctx.tenantId,
      orderId,
      actor: ctx,
      type: 'CLAIM',
      note: dto.description,
    });
    return this.mapClaim(claim);
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────
  private async currentNames(events: { actorId: string | null }[]) {
    const ids = [
      ...new Set(events.flatMap((e) => (e.actorId ? [e.actorId] : []))),
    ];
    if (ids.length === 0) return new Map<string, string>();
    const users = await this.prisma.user.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true },
    });
    return new Map(users.map((u) => [u.id, u.name]));
  }

  private rangeWhere(
    ctx: TenantContext,
    from?: string,
    to?: string,
    terminalId?: string,
  ): Prisma.OrderWhereInput {
    return {
      tenantId: ctx.tenantId,
      branchId: ctx.branchId,
      status: 'CLOSED',
      ...(terminalId ? { terminalId } : {}),
      ...(from || to
        ? {
            OR: [
              {
                businessDay: null,
                closedAt: {
                  ...(from ? { gte: businessDayStart(from) } : {}),
                  ...(to ? { lte: businessDayEnd(to) } : {}),
                },
              },
              // La que el dueño movió cuenta en el día que eligió.
              {
                businessDay: {
                  ...(from ? { gte: from.slice(0, 10) } : {}),
                  ...(to ? { lte: to.slice(0, 10) } : {}),
                },
              },
            ],
          }
        : {}),
    };
  }

  private async cashSessionByOrder(orderIds: string[]) {
    const map = new Map<string, string>();
    if (orderIds.length === 0) return map;
    const movements = await this.prisma.cashMovement.findMany({
      where: { type: CashMovementType.SALE, reference: { in: orderIds } },
      select: { reference: true, sessionId: true },
    });
    for (const m of movements) {
      if (m.reference) map.set(m.reference, m.sessionId);
    }
    return map;
  }

  private toSaleRecord(order: SaleOrder, cashSessionId?: string) {
    const subtotalCOP = order.items.reduce(
      (s, i) => s + i.priceCOP * i.qty,
      0,
    );
    // Unidades que se sirvieron sin cobrar, para que el desglose por producto
    // cuente lo que salió sin inflar lo vendido.
    const serviceQty = new Map<string, number>();
    for (const split of order.paymentSplits.filter(isServiceSplit)) {
      for (const i of split.items) {
        serviceQty.set(i.productId, (serviceQty.get(i.productId) ?? 0) + i.qty);
      }
    }
    const takeServiceQty = (productId: string, qty: number) => {
      const taken = Math.min(qty, serviceQty.get(productId) ?? 0);
      if (taken > 0) {
        serviceQty.set(productId, serviceQty.get(productId)! - taken);
      }
      return taken;
    };
    const payments = order.paymentSplits.flatMap((split) =>
      split.contributions.map((c) => ({
        method: c.method,
        amount: c.amount,
        cardType: c.cardType ?? undefined,
        cashReceived: c.cashReceived ?? undefined,
        cashChange: c.cashChange ?? undefined,
      })),
    );

    return {
      id: order.id,
      tenantId: order.tenantId,
      branchId: order.branchId,
      terminalId: order.terminalId ?? undefined,
      orderId: order.id,
      tableCode: order.table?.code ?? undefined,
      // Zona ACTUAL de la mesa: la orden no guarda en cuál estaba al venderse.
      areaId: order.table?.areaId ?? null,
      areaName: order.table?.area?.name ?? null,
      waiterName: order.waiter?.name ?? undefined,
      items: order.items.map((i) => ({
        productId: i.productId,
        name: i.name,
        qty: i.qty,
        priceCOP: i.priceCOP,
        serviceQty: takeServiceQty(i.productId, i.qty),
      })),
      payments,
      subtotalCOP,
      totalCOP: order.totalCOP ?? subtotalCOP,
      closedAt: order.closedAt?.toISOString() ?? null,
      businessDay: order.closedAt
        ? saleDayOf({ closedAt: order.closedAt, businessDay: order.businessDay })
        : null,
      events: order.events
        .slice()
        .sort((a, b) => a.at.getTime() - b.at.getTime())
        .map((e) => this.mapEvent(e)),
      timings: computeTimings(order.events, order.closedAt),
      claims: order.claims.map((c) => this.mapClaim(c)),
      attention: buildAttention(order.events, order.waiter?.name),
      cashSessionId: cashSessionId ?? undefined,
    };
  }

  private mapEvent(e: OrderEvent) {
    return {
      id: e.id,
      orderId: e.orderId,
      type: e.type, // enum en MAYÚSCULA, tal cual lo espera el front
      at: e.at.toISOString(),
      ticketId: e.ticketId ?? undefined,
      note: e.note ?? undefined,
      metadata: e.metadata ?? undefined,
      actorId: e.actorId ?? undefined,
      actorName: e.actorName ?? undefined,
      actorRole: e.actorRole ?? undefined,
    };
  }

  // Shape FE (Anexo A §A1): severity minúscula, `byUser` plano (nombre).
  private mapClaim(c: OrderClaim) {
    return {
      id: c.id,
      at: c.at.toISOString(),
      description: c.description,
      severity: c.severity.toLowerCase(), // low | medium | high
      byUser: c.byUserName ?? undefined,
      resolution: c.resolution ?? undefined,
      resolvedAt: c.resolvedAt?.toISOString() ?? undefined,
    };
  }
}
