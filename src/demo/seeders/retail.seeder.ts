import { Prisma } from '@prisma/client';
import {
  atCO,
  cop,
  localHourCO,
  pad,
  roundTo,
  seedExpenses,
  SeedContext,
  trend,
  weekdayCO,
} from './seed-context';

/**
 * Tienda de accesorios de celular: ventas con abonos, algún mayoreo, variantes
 * por color, stock bajo en unos pocos productos y kardex que cuadra fila por
 * fila. Misma forma que `scripts/seed-demo-showcase.ts`, con menos historia.
 */

const COLORS = {
  negro: ['Negro', '#111111'],
  blanco: ['Blanco', '#f5f5f5'],
  azul: ['Azul', '#1d4ed8'],
  rosado: ['Rosado', '#f472b6'],
  verde: ['Verde', '#16a34a'],
  gris: ['Gris', '#6b7280'],
} as const;
type ColorKey = keyof typeof COLORS;

const CATALOG: { cat: string; emoji: string; items: { name: string; price: number; weight: number; colors?: ColorKey[]; stock?: number }[] }[] = [
  { cat: 'Fundas', emoji: '📱', items: [
    { name: 'Funda silicona iPhone 15', price: 35000, weight: 8, colors: ['negro', 'azul', 'rosado', 'verde'] },
    { name: 'Funda antichoque Galaxy A55', price: 32000, weight: 6, colors: ['negro', 'gris', 'azul'] },
    { name: 'Funda transparente MagSafe', price: 45000, weight: 4 },
  ] },
  { cat: 'Vidrios templados', emoji: '🛡️', items: [
    { name: 'Vidrio templado 9D', price: 15000, weight: 10 },
    { name: 'Vidrio antiespía', price: 28000, weight: 4 },
    { name: 'Protector de cámara', price: 18000, weight: 3, stock: 2 },
  ] },
  { cat: 'Cargadores', emoji: '🔌', items: [
    { name: 'Cargador carga rápida 20 W', price: 49000, weight: 6 },
    { name: 'Power bank 10.000 mAh', price: 89000, weight: 3, colors: ['negro', 'blanco'] },
    { name: 'Cargador inalámbrico', price: 65000, weight: 2, stock: 1 },
  ] },
  { cat: 'Cables', emoji: '🔗', items: [
    { name: 'Cable USB-C a USB-C 1 m', price: 22000, weight: 6 },
    { name: 'Cable Lightning 1 m', price: 25000, weight: 5 },
  ] },
  { cat: 'Audio', emoji: '🎧', items: [
    { name: 'Audífonos inalámbricos TWS', price: 99000, weight: 5, colors: ['negro', 'blanco'] },
    { name: 'Parlante bluetooth mini', price: 120000, weight: 2, colors: ['negro', 'azul', 'rosado'] },
  ] },
  { cat: 'Relojes', emoji: '⌚', items: [
    { name: 'Smartwatch deportivo', price: 159000, weight: 2, colors: ['negro', 'rosado', 'gris'] },
    { name: 'Correa de silicona', price: 30000, weight: 3, colors: ['negro', 'blanco', 'azul', 'verde'] },
  ] },
];

const PAY_LABEL: Record<string, string> = { CASH: 'Efectivo', TRANSFER: 'Transferencia', CARD: 'Tarjeta' };
const RETAIL_DOW = [1.3, 0.7, 0.8, 0.9, 1.0, 1.3, 1.6];

export async function seedRetailDemo(ctx: SeedContext): Promise<void> {
  const { prisma, rnd, now } = ctx;
  const t = { tenantId: ctx.tenantId, branchId: ctx.branchId };

  // Mismo id que usan la migración y ensureDefaultLocation.
  const locationId = `loc_${ctx.tenantId}_${ctx.branchId}`;
  await prisma.retailStockLocation.create({ data: { id: locationId, ...t, name: 'Bodega principal', isDefault: true, sortOrder: 0 } });

  type Unit = { productId: string; variantId: string | null; label: string | null; key: string };
  type RP = { id: string; name: string; sku: string; price: number; cost: number; w6: number; weight: number; units: Unit[]; lowStock?: number };
  const products: RP[] = [];
  const variants: Prisma.RetailProductVariantCreateManyInput[] = [];
  let skuSeq = 0;

  await prisma.retailCategory.createMany({
    data: CATALOG.map((c, ci) => ({ id: `${ctx.tenantId}-cat-${ci}`, ...t, name: c.cat, emoji: c.emoji, sortOrder: ci })),
  });

  for (const [ci, c] of CATALOG.entries()) {
    const categoryId = `${ctx.tenantId}-cat-${ci}`;
    for (const [pi, it] of c.items.entries()) {
      const id = `${ctx.tenantId}-prod-${ci}-${pi}`;
      const sku = `DEMO-${pad(++skuSeq, 4)}`;
      const cost = roundTo(it.price * rnd.between(0.42, 0.55), 500);
      const optionId = `${id}-opt-color`;
      const options = it.colors
        ? [{
            id: optionId, kind: 'color', label: 'Color', required: true,
            values: it.colors.map((k) => ({ id: `${id}-${k}`, label: COLORS[k][0], copy: null, hex: COLORS[k][1], imageUrls: [], isAvailable: true })),
          }]
        : null;

      await prisma.retailProduct.create({
        data: {
          id, ...t, categoryId, sku, name: it.name, brand: 'Genérico',
          costCOP: cost, avgCostCOP: cost, priceCOP: it.price,
          saleMarginPct: Math.round((1 - cost / it.price) * 1000) / 10,
          wholesalePrice6COP: roundTo(it.price * 0.85, 1000),
          wholesalePrice12COP: roundTo(it.price * 0.78, 1000),
          emoji: c.emoji, imageUrls: [], videoUrls: [], minStock: 3, sortOrder: pi,
          options: options ?? Prisma.DbNull,
          stockOptionId: it.colors ? optionId : null,
          stockOptionIds: it.colors ? [optionId] : [],
        },
      });

      const units: Unit[] = [];
      if (it.colors) {
        for (const k of it.colors) {
          const variantId = `${id}-var-${k}`;
          variants.push({ id: variantId, ...t, productId: id, optionValueId: `${id}-${k}`, optionValueIds: [`${id}-${k}`], combinationKey: `${id}-${k}`, label: COLORS[k][0], sku: `${sku}-${k.toUpperCase()}`, minStock: 1 });
          units.push({ productId: id, variantId, label: COLORS[k][0], key: variantId });
        }
      } else {
        units.push({ productId: id, variantId: null, label: null, key: id });
      }
      products.push({ id, name: it.name, sku, price: it.price, cost, w6: roundTo(it.price * 0.85, 1000), weight: it.weight, units, lowStock: it.stock });
    }
  }
  await prisma.retailProductVariant.createMany({ data: variants });

  const customers = Array.from({ length: 20 }, (_, i) => ({
    id: `${ctx.tenantId}-cli-${pad(i + 1)}`,
    name: `Cliente Demo ${pad(i + 1)}`,
    phone: `30100${pad(i + 1, 5)}`,
    weight: i < 6 ? 5 : 1,
  }));
  await prisma.retailCustomer.createMany({ data: customers.map((c) => ({ id: c.id, ...t, name: c.name, phone: c.phone, createdAt: atCO(now, ctx.days + 2, 9) })) });

  // Ventas
  type Line = { p: RP; u: Unit; qty: number; unitPrice: number };
  const sales: Prisma.RetailSaleCreateManyInput[] = [];
  const saleItems: Prisma.RetailSaleItemCreateManyInput[] = [];
  const payments: Prisma.RetailSalePaymentCreateManyInput[] = [];
  const saleEvents: Prisma.RetailSaleEventCreateManyInput[] = [];
  const sold: { u: Unit; qty: number; at: Date; code: string; cost: number }[] = [];
  let seq = 0;
  const nowHour = localHourCO(now);
  const owner = { userId: ctx.ownerId, userName: ctx.ownerName };

  for (let d = ctx.days; d >= 0; d--) {
    let count = Math.round(5 * RETAIL_DOW[weekdayCO(now, d)] * trend(ctx, d) * rnd.between(0.7, 1.3));
    let range: [number, number] = [9.5, 19.5];
    if (d === 0) {
      range = [9.5, Math.min(Math.max(nowHour - 0.3, 9.6), 19.5)];
      count = nowHour < 10 ? 0 : Math.max(2, Math.round((count * (range[1] - range[0])) / 10));
    }
    const times = Array.from({ length: count }, () => atCO(now, d, 0, Math.floor(rnd.between(range[0], range[1]) * 60))).sort((a, b) => a.getTime() - b.getTime());

    for (const soldAt of times) {
      const code = `RS-${pad(++seq, 6)}`;
      const id = `${ctx.tenantId}-sale-${pad(seq, 5)}`;
      const wholesale = rnd.chance(0.03);
      const lines: Line[] = [];
      const nLines = wholesale ? 1 : rnd.weighted([{ n: 1, weight: 6 }, { n: 2, weight: 3 }, { n: 3, weight: 1 }]).n;
      for (let i = 0; i < nLines; i++) {
        const p = rnd.weighted(products);
        if (lines.some((l) => l.p.id === p.id)) continue;
        lines.push({ p, u: rnd.pick(p.units), qty: wholesale ? 6 : rnd.chance(0.1) ? 2 : 1, unitPrice: wholesale ? p.w6 : p.price });
      }
      const subtotal = lines.reduce((s, l) => s + l.unitPrice * l.qty, 0);
      const discount = !wholesale && subtotal > 80000 && rnd.chance(0.15) ? roundTo(subtotal * 0.05, 1000) : 0;
      const shipping = rnd.chance(0.06) ? 12000 : 0;
      const total = subtotal - discount + shipping;
      const cost = lines.reduce((s, l) => s + l.p.cost * l.qty, 0);
      const method = rnd.weighted([{ m: 'CASH', weight: 45 }, { m: 'TRANSFER', weight: 38 }, { m: 'CARD', weight: 17 }]).m as 'CASH' | 'TRANSFER' | 'CARD';
      const customer = wholesale || rnd.chance(0.6) ? rnd.weighted(customers) : null;

      // Abonos: algunas ventas recientes quedan con saldo (para la bandeja de cobro).
      const status = customer && d <= 10 && rnd.chance(0.12) ? (rnd.chance(0.6) ? 'PARTIAL' : 'PENDING') : 'PAID';
      const paid = status === 'PAID' ? total : status === 'PARTIAL' ? roundTo(total * 0.5, 1000) : 0;
      const received = method === 'CASH' && paid > 0 ? Math.ceil(paid / 10000) * 10000 : null;

      sales.push({
        id, ...t, code, customerId: customer?.id ?? null, userId: ctx.ownerId,
        saleType: wholesale ? 'WHOLESALE' : 'RETAIL',
        paymentStatus: status, paidCOP: paid, paidAt: status === 'PAID' ? soldAt : null,
        deliveryStatus: 'DELIVERED', deliveredAt: soldAt,
        subtotalCOP: subtotal, discountCOP: discount, shippingCOP: shipping, totalCOP: total, costCOP: cost,
        paymentMethod: method, receivedCOP: received, changeCOP: received !== null ? received - paid : null,
        soldAt, createdAt: soldAt,
      });
      for (const l of lines) {
        saleItems.push({
          saleId: id, productId: l.p.id, variantId: l.u.variantId, name: l.p.name, variantLabel: l.u.label, sku: l.p.sku,
          quantity: l.qty, deliveredQty: l.qty, unitPriceCOP: l.unitPrice, unitCostCOP: l.p.cost, totalCOP: l.unitPrice * l.qty, locationId,
        });
        sold.push({ u: l.u, qty: l.qty, at: soldAt, code, cost: l.p.cost });
      }
      if (paid > 0) {
        payments.push({ ...t, saleId: id, amountCOP: paid, method, paidAt: soldAt, settledAt: soldAt, ...owner, createdAt: soldAt });
      }
      saleEvents.push({
        ...t, saleId: id, kind: 'CREATED', ...owner, occurredAt: soldAt,
        summary: status === 'PAID'
          ? `Venta registrada por ${cop(total)}, cobrada (${PAY_LABEL[method]})`
          : paid > 0
            ? `Venta registrada por ${cop(total)} · abonó ${cop(paid)} (${PAY_LABEL[method]}) · quedan ${cop(total - paid)}`
            : `Venta registrada por ${cop(total)}, sin cobrar`,
      });
    }
  }

  await prisma.retailSale.createMany({ data: sales });
  await prisma.retailSaleItem.createMany({ data: saleItems });
  await prisma.retailSalePayment.createMany({ data: payments });
  await prisma.retailSaleEvent.createMany({ data: saleEvents });

  // Inventario: se fija el saldo final y la carga inicial es saldo + vendido,
  // así el kardex cuadra fila por fila. Unos pocos quedan bajo el mínimo.
  const soldByUnit = new Map<string, number>();
  for (const s of sold) soldByUnit.set(s.u.key, (soldByUnit.get(s.u.key) ?? 0) + s.qty);

  const movements: Prisma.RetailStockMovementCreateManyInput[] = [];
  const balances: Prisma.RetailStockBalanceCreateManyInput[] = [];
  const stockAfter = new Map<string, number>();
  const finalByUnit = new Map<string, number>();

  for (const p of products) {
    for (const u of p.units) {
      const final = p.lowStock !== undefined ? p.lowStock : p.units.length > 1 ? rnd.int(2, 9) : rnd.int(6, 25);
      const initial = final + (soldByUnit.get(u.key) ?? 0);
      finalByUnit.set(u.key, final);
      stockAfter.set(u.key, initial);
      movements.push({ ...t, productId: u.productId, variantId: u.variantId, type: 'INITIAL', quantity: initial, stockAfter: initial, locationId, unitCostCOP: p.cost, reason: 'Carga inicial', userId: ctx.ownerId, createdAt: atCO(now, ctx.days + 1, 9) });
      balances.push({ ...t, locationId, productId: u.productId, variantId: u.variantId, qty: final });
    }
  }
  for (const s of sold) {
    const after = stockAfter.get(s.u.key)! - s.qty;
    stockAfter.set(s.u.key, after);
    movements.push({ ...t, productId: s.u.productId, variantId: s.u.variantId, type: 'SALE', quantity: -s.qty, stockAfter: after, locationId, unitCostCOP: s.cost, reference: s.code, userId: ctx.ownerId, createdAt: s.at });
  }
  await prisma.retailStockMovement.createMany({ data: movements });
  await prisma.retailStockBalance.createMany({ data: balances });

  for (const p of products) {
    const stock = p.units.reduce((s, u) => s + finalByUnit.get(u.key)!, 0);
    await prisma.retailProduct.update({ where: { id: p.id }, data: { stock } });
    for (const u of p.units) {
      if (u.variantId) await prisma.retailProductVariant.update({ where: { id: u.variantId }, data: { stock: finalByUnit.get(u.key)! } });
    }
  }

  await prisma.$executeRaw`
    UPDATE retail_customers c SET
      "totalSpentCOP" = s.total, "salesCount" = s.n, "lastPurchaseAt" = s.last
    FROM (
      SELECT "customerId", sum("totalCOP")::int total, count(*)::int n, max("soldAt") last
      FROM retail_sales
      WHERE "tenantId" = ${ctx.tenantId} AND status = 'COMPLETED' AND "customerId" IS NOT NULL
      GROUP BY "customerId"
    ) s
    WHERE c.id = s."customerId"`;

  await seedExpenses(ctx, [
    { category: 'RENT', concept: 'Arriendo local', amountCOP: 1300000, dayOfMonth: 1 },
    { category: 'UTILITIES', concept: 'Luz e internet', amountCOP: 210000, dayOfMonth: 12, jitter: 0.1 },
    { category: 'INVENTORY_PURCHASE', concept: 'Pedido a proveedor', amountCOP: 1800000, everyDays: 15, jitter: 0.25 },
    { category: 'OPERATIONS', concept: 'Publicidad en redes', amountCOP: 150000, everyDays: 7, jitter: 0.2 },
  ]);
}
