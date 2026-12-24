import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { TenantContext } from '../../auth/types/tenant-context.interface';
import { formatCOP } from '../../common/date.util';

/**
 * [VERTICAL_RETAIL] Ganancia del vendedor o bodega por venta.
 *
 * SE DESCUENTA DEL SALDO, NUNCA DE LO YA PAGADO. Bajar el total por debajo de lo
 * abonado obligaría a anular abonos que sí entraron a la caja. Por eso cada
 * descuento se topa con lo que esa venta todavía debe; lo que no cabe pasa a
 * otra deuda de la misma persona, y si no hay más, queda pendiente.
 */

type Tx = Prisma.TransactionClient;
type SyncSale = (tx: Tx, saleId: string) => Promise<unknown>;

export interface PlannedDiscount {
  commissionSaleId: string;
  targetSaleId: string;
  amountCOP: number;
}

/**
 * A qué deuda va cada ganancia: primero la de su propia venta y después, con lo
 * que sobre, las demás en el orden que lleguen (de la más antigua a la más nueva).
 */
export function planDiscounts(
  pending: Array<{ saleId: string; amountCOP: number }>,
  debts: Array<{ saleId: string; balanceCOP: number }>,
): PlannedDiscount[] {
  const left = new Map(debts.map((d) => [d.saleId, Math.max(0, d.balanceCOP)]));
  const rest = pending.map((p) => ({ ...p }));
  const plan: PlannedDiscount[] = [];
  const take = (row: (typeof rest)[number], targetSaleId: string) => {
    const amountCOP = Math.min(row.amountCOP, left.get(targetSaleId) ?? 0);
    if (amountCOP <= 0) return;
    row.amountCOP -= amountCOP;
    left.set(targetSaleId, (left.get(targetSaleId) ?? 0) - amountCOP);
    plan.push({ commissionSaleId: row.saleId, targetSaleId, amountCOP });
  };
  for (const row of rest) take(row, row.saleId);
  for (const row of rest) for (const debt of debts) take(row, debt.saleId);
  return plan;
}

/** El valor que da un %, en pesos enteros. */
export function commissionCOP(baseCOP: number, pct: number): number {
  return Math.round((baseCOP * pct) / 100);
}

/**
 * Sobre qué se calcula: la mercancía con sus descuentos normales, sin flete y
 * sin contar como descuento las ganancias ya descontadas (si no, aplicarla dos
 * veces daría dos valores distintos). Con `locationIds`, solo las líneas que
 * salieron de esas bodegas: es el caso de una venta hecha a otra persona.
 */
export function commissionBase(
  sale: {
    subtotalCOP: number;
    discountCOP: number;
    items: Array<{ totalCOP: number; locationId: string | null }>;
    commissionDiscounts: Array<{ amountCOP: number }>;
  },
  locationIds?: string[],
): number {
  const fromCommissions = sale.commissionDiscounts.reduce(
    (sum, row) => sum + row.amountCOP,
    0,
  );
  const net =
    sale.subtotalCOP - Math.max(0, sale.discountCOP - fromCommissions);
  if (!locationIds || sale.subtotalCOP <= 0) return Math.max(0, net);
  const mine = sale.items
    .filter((item) => item.locationId && locationIds.includes(item.locationId))
    .reduce((sum, item) => sum + item.totalCOP, 0);
  return Math.max(0, Math.round((net * mine) / sale.subtotalCOP));
}

export function logCommissionEvent(
  tx: Tx,
  ctx: TenantContext,
  saleId: string,
  summary: string,
  note?: string | null,
  detail?: Prisma.InputJsonValue,
) {
  return tx.retailSaleEvent.create({
    data: {
      tenantId: ctx.tenantId,
      branchId: ctx.branchId,
      saleId,
      kind: 'COMMISSION',
      summary,
      note: note ?? null,
      ...(detail !== undefined ? { detail } : {}),
      userId: ctx.userId,
      userName: ctx.name,
    },
  });
}

/** Mueve el total de la venta por una ganancia. `deltaCOP` > 0 descuenta. */
async function shiftSaleTotal(
  tx: Tx,
  saleId: string,
  deltaCOP: number,
  sync: SyncSale,
) {
  const sale = await tx.retailSale.update({
    where: { id: saleId },
    data: {
      discountCOP: { increment: deltaCOP },
      totalCOP: { decrement: deltaCOP },
    },
    select: { totalCOP: true, paidCOP: true, customerId: true },
  });
  if (deltaCOP > 0 && sale.totalCOP < sale.paidCOP) {
    throw new BadRequestException(
      'El saldo de una venta cambió mientras se descontaba: intenta de nuevo',
    );
  }
  if (sale.customerId) {
    await tx.retailCustomer.update({
      where: { id: sale.customerId },
      data: { totalSpentCOP: { decrement: deltaCOP } },
    });
  }
  await sync(tx, saleId);
  // La ganancia cubrió todo lo que debía: sin abonos, `sync` la dejaría por cobrar.
  if (sale.totalCOP === 0) {
    await tx.retailSale.update({
      where: { id: saleId },
      data: { paymentStatus: 'PAID', paidAt: new Date() },
    });
  }
}

/** Descuenta de la deuda de la persona lo pendiente de esas ganancias (o de todas). */
export async function discountPendingCommissions(
  tx: Tx,
  ctx: TenantContext,
  customerId: string,
  sync: SyncSale,
  saleIds?: string[],
): Promise<number> {
  const commissions = await tx.retailSaleCommission.findMany({
    where: {
      tenantId: ctx.tenantId,
      branchId: ctx.branchId,
      customerId,
      sale: { status: 'COMPLETED' },
      ...(saleIds ? { saleId: { in: saleIds } } : {}),
    },
    include: {
      discounts: { select: { amountCOP: true } },
      sale: { select: { code: true } },
    },
    orderBy: { sale: { soldAt: 'asc' } },
  });
  const debts = await tx.retailSale.findMany({
    where: {
      tenantId: ctx.tenantId,
      branchId: ctx.branchId,
      customerId,
      status: 'COMPLETED',
      paymentStatus: { not: 'PAID' },
    },
    orderBy: [{ soldAt: 'asc' }, { id: 'asc' }],
    select: { id: true, totalCOP: true, paidCOP: true },
  });
  const plan = planDiscounts(
    commissions.map((row) => ({
      saleId: row.saleId,
      amountCOP:
        row.agreedCOP - row.discounts.reduce((sum, d) => sum + d.amountCOP, 0),
    })),
    debts.map((sale) => ({
      saleId: sale.id,
      balanceCOP: sale.totalCOP - sale.paidCOP,
    })),
  );
  const bySale = new Map(commissions.map((row) => [row.saleId, row]));
  for (const row of plan) {
    const commission = bySale.get(row.commissionSaleId)!;
    await tx.retailCommissionDiscount.create({
      data: {
        tenantId: ctx.tenantId,
        commissionId: commission.id,
        saleId: row.targetSaleId,
        amountCOP: row.amountCOP,
      },
    });
    await shiftSaleTotal(tx, row.targetSaleId, row.amountCOP, sync);
    await logCommissionEvent(
      tx,
      ctx,
      row.targetSaleId,
      `Se descontaron ${formatCOP(row.amountCOP)} por la ganancia de ${commission.beneficiaryName}` +
        (row.targetSaleId === row.commissionSaleId
          ? ''
          : ` en la venta ${commission.sale.code}`),
      null,
      { amountCOP: row.amountCOP, fromSaleId: row.commissionSaleId },
    );
  }
  return plan.reduce((sum, row) => sum + row.amountCOP, 0);
}

/**
 * Quita la ganancia de una venta: lo descontado vuelve a ser deuda, en esta y en
 * las otras ventas donde se hubiera usado.
 */
export async function removeCommission(
  tx: Tx,
  ctx: TenantContext,
  saleId: string,
  sync: SyncSale,
  reason: string,
): Promise<boolean> {
  const commission = await tx.retailSaleCommission.findUnique({
    where: { saleId },
    include: { discounts: true },
  });
  if (!commission) return false;
  await tx.retailSaleCommission.delete({ where: { id: commission.id } });
  for (const row of commission.discounts) {
    await shiftSaleTotal(tx, row.saleId, -row.amountCOP, sync);
    if (row.saleId !== saleId) {
      await logCommissionEvent(
        tx,
        ctx,
        row.saleId,
        `Volvieron al saldo ${formatCOP(row.amountCOP)} que se habían descontado`,
        reason,
      );
    }
  }
  await logCommissionEvent(
    tx,
    ctx,
    saleId,
    `Se quitó la ganancia de ${commission.beneficiaryName}: ${formatCOP(commission.agreedCOP)}`,
    reason,
  );
  return true;
}

/** Al anular una venta: su ganancia se quita y lo que otras le descontaron queda pendiente. */
export async function releaseSaleCommissions(
  tx: Tx,
  ctx: TenantContext,
  saleId: string,
  sync: SyncSale,
) {
  await removeCommission(tx, ctx, saleId, sync, 'La venta se anuló');
  const received = await tx.retailCommissionDiscount.findMany({
    where: { saleId },
  });
  for (const row of received) {
    await tx.retailCommissionDiscount.delete({ where: { id: row.id } });
    await shiftSaleTotal(tx, saleId, -row.amountCOP, sync);
  }
}
