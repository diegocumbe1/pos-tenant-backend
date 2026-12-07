import { Prisma } from '@prisma/client';
import {
  addMin,
  atCO,
  localHourCO,
  pad,
  roundTo,
  seedExpenses,
  seedStaffUser,
  SeedContext,
  trend,
  weekdayCO,
} from './seed-context';

/**
 * Restaurante de comida rápida de noche: ticket ~$50k, ~17 órdenes por día,
 * salón con mesas ocupadas ahora mismo y caja abierta. Misma forma que
 * `scripts/seed-demo-showcase.ts`, con menos días de historia.
 */

const MENU: { cat: string; emoji: string; items: [string, number, number][] }[] = [
  // [nombre, precio, peso de popularidad]
  { cat: 'Hamburguesas', emoji: '🍔', items: [['Hamburguesa clásica', 16000, 10], ['Hamburguesa doble carne', 22000, 7], ['Hamburguesa pollo crispy', 19000, 6], ['Hamburguesa BBQ tocineta', 21000, 6]] },
  { cat: 'Perros', emoji: '🌭', items: [['Perro sencillo', 13000, 5], ['Perro especial', 16000, 5]] },
  { cat: 'Salchipapas', emoji: '🍟', items: [['Salchipapa sencilla', 16000, 6], ['Salchipapa de la casa', 25000, 5]] },
  { cat: 'Grill', emoji: '🥩', items: [['Churrasco 300 g', 32000, 3], ['Pechuga a la plancha', 26000, 3]] },
  { cat: 'Limonadas', emoji: '🍋', items: [['Limonada natural', 8000, 6], ['Limonada de coco', 12000, 5]] },
  { cat: 'Bebidas', emoji: '🥤', items: [['Gaseosa 400 ml', 4000, 9], ['Agua sin gas', 3000, 3], ['Jugo natural', 7000, 5]] },
  { cat: 'Cervezas', emoji: '🍺', items: [['Cerveza nacional', 6000, 6], ['Cerveza artesanal', 11000, 2]] },
  { cat: 'Adiciones', emoji: '➕', items: [['Porción de papas', 5000, 4], ['Queso extra', 3000, 3]] },
];
const MAIN_CATS = new Set(['Hamburguesas', 'Perros', 'Salchipapas', 'Grill']);
const DRINK_CATS = new Set(['Limonadas', 'Bebidas', 'Cervezas']);

/** Ocupación por día de la semana (0 = domingo): comida rápida de noche. */
const REST_DOW = [1.1, 0.6, 0.7, 0.8, 0.95, 1.4, 1.6];

export async function seedRestaurantDemo(ctx: SeedContext): Promise<void> {
  const { prisma, rnd, now } = ctx;
  const t = { tenantId: ctx.tenantId, branchId: ctx.branchId };

  const waiterRole = ctx.roleIds.WAITER ?? ctx.roleIds.OWNER;
  const waiters = [
    await seedStaffUser(ctx, waiterRole, 1, 'Mesero'),
    await seedStaffUser(ctx, waiterRole, 2, 'Mesero'),
  ];

  // Carta
  type P = { id: string; name: string; price: number; cost: number; cat: string; weight: number };
  const products: P[] = [];
  const categories: Prisma.ProductCategoryCreateManyInput[] = [];
  const productRows: Prisma.ProductCreateManyInput[] = [];
  for (const [ci, c] of MENU.entries()) {
    const categoryId = `${ctx.tenantId}-cat-${ci}`;
    categories.push({ id: categoryId, ...t, name: c.cat, emoji: c.emoji, sortOrder: ci });
    for (const [pi, [name, price, weight]] of c.items.entries()) {
      const id = `${ctx.tenantId}-prod-${ci}-${pi}`;
      const cost = roundTo(price * rnd.between(0.38, 0.52), 100);
      products.push({ id, name, price, cost, cat: c.cat, weight });
      productRows.push({ id, ...t, categoryId, name, priceCOP: price, emoji: c.emoji, sortOrder: pi });
    }
  }
  await prisma.productCategory.createMany({ data: categories });
  await prisma.product.createMany({ data: productRows });
  const mains = products.filter((p) => MAIN_CATS.has(p.cat));
  const drinks = products.filter((p) => DRINK_CATS.has(p.cat));
  const extras = products.filter((p) => p.cat === 'Adiciones');

  // Salón
  const AREAS: { name: string; emoji: string; tables: { code: string; seats: number; shape: string }[] }[] = [
    { name: 'Salón', emoji: '🍽️', tables: Array.from({ length: 8 }, (_, i) => ({ code: `M-${i + 1}`, seats: 4, shape: i < 5 ? 'RECTANGLE' : 'ROUND' })) },
    { name: 'Terraza', emoji: '🌙', tables: Array.from({ length: 4 }, (_, i) => ({ code: `T-0${i + 1}`, seats: 4, shape: 'ROUND' })) },
    { name: 'Barra', emoji: '🍺', tables: Array.from({ length: 3 }, (_, i) => ({ code: `B-${i + 1}`, seats: 1, shape: 'SQUARE' })) },
  ];
  const tables: { id: string; code: string; seats: number }[] = [];
  const areaRows: Prisma.AreaCreateManyInput[] = [];
  const tableRows: Prisma.RestaurantTableCreateManyInput[] = [];
  for (const [ai, a] of AREAS.entries()) {
    const areaId = `${ctx.tenantId}-area-${ai}`;
    areaRows.push({ id: areaId, ...t, name: a.name, emoji: a.emoji });
    for (const tb of a.tables) {
      const id = `${ctx.tenantId}-table-${tb.code}`;
      tables.push({ id, code: tb.code, seats: tb.seats });
      tableRows.push({ id, ...t, areaId, code: tb.code, seats: tb.seats, shape: tb.shape });
    }
  }
  await prisma.area.createMany({ data: areaRows });
  await prisma.restaurantTable.createMany({ data: tableRows });

  // Comanda: un plato fuerte por persona, bebida casi siempre, adición a veces.
  function buildOrderLines(people: number) {
    const lines = new Map<string, { p: P; qty: number }>();
    const add = (p: P) => {
      const cur = lines.get(p.id);
      if (cur) cur.qty++;
      else lines.set(p.id, { p, qty: 1 });
    };
    for (let i = 0; i < people; i++) {
      add(rnd.weighted(mains));
      if (rnd.chance(0.75)) add(rnd.weighted(drinks));
      if (rnd.chance(0.2)) add(rnd.weighted(extras));
    }
    return [...lines.values()];
  }

  const TERMINAL = `api-terminal:${ctx.branchId}`;
  const orders: Prisma.OrderCreateManyInput[] = [];
  const items: Prisma.OrderItemCreateManyInput[] = [];
  const splits: Prisma.PaymentSplitCreateManyInput[] = [];
  const contribs: Prisma.PaymentContributionCreateManyInput[] = [];
  const splitItems: Prisma.PaymentSplitItemCreateManyInput[] = [];
  const todaySales: { orderId: string; method: string; amount: number; at: Date }[] = [];
  let seq = 0;
  const nowHour = localHourCO(now);

  for (let d = ctx.days; d >= 0; d--) {
    let count = Math.round(17 * REST_DOW[weekdayCO(now, d)] * trend(ctx, d) * rnd.between(0.85, 1.15));
    // Hoy: solo lo que ya pasó, con almuerzo para que "ventas de hoy" no quede en cero de día.
    let hourRange: [number, number] = [18, 25];
    if (d === 0) {
      if (nowHour < 12.5) count = 0;
      else {
        hourRange = [12, Math.min(nowHour - 0.5, 25)];
        count = Math.max(4, Math.round((count * (hourRange[1] - hourRange[0])) / 9));
      }
    }
    for (let k = 0; k < count; k++) {
      const id = `${ctx.tenantId}-ord-${pad(++seq, 5)}`;
      const opened = atCO(now, d, 0, Math.floor(rnd.between(hourRange[0], hourRange[1]) * 60));
      const closed = addMin(opened, rnd.int(25, 70));
      const table = rnd.pick(tables);
      const people = rnd.weighted([{ n: 1, weight: 3 }, { n: 2, weight: 4 }, { n: 3, weight: 2 }, { n: 4, weight: 2 }]).n;
      const lines = buildOrderLines(Math.min(table.seats, people));
      const total = lines.reduce((s, l) => s + l.p.price * l.qty, 0);
      const cost = lines.reduce((s, l) => s + l.p.cost * l.qty, 0);

      orders.push({ id, ...t, tableId: table.id, terminalId: TERMINAL, waiterId: rnd.pick(waiters), status: 'CLOSED', totalCOP: total, costCOP: cost, createdAt: opened, closedAt: closed });
      for (const l of lines) {
        items.push({ orderId: id, productId: l.p.id, lineKey: l.p.id, name: l.p.name, priceCOP: l.p.price, unitCostCOP: l.p.cost, qty: l.qty, sentQty: l.qty, addedAt: opened });
      }

      const splitId = `${id}-split`;
      splits.push({ id: splitId, tenantId: ctx.tenantId, orderId: id, totalCOP: total, paidAt: closed });
      for (const l of lines) {
        splitItems.push({ splitId, productId: l.p.id, name: l.p.name, qty: l.qty, priceCOP: l.p.price, unitCostCOP: l.p.cost });
      }
      const method = rnd.weighted([{ m: 'cash', weight: 72 }, { m: 'qr', weight: 18 }, { m: 'card', weight: 10 }]).m;
      const step = total > 50000 ? 50000 : 10000;
      const received = method === 'cash' ? Math.ceil(total / step) * step : null;
      contribs.push({
        splitId,
        method,
        amount: total,
        cardType: method === 'card' ? rnd.pick(['credit', 'debit']) : null,
        cashReceived: received,
        cashChange: received !== null ? received - total : null,
      });
      if (d === 0) todaySales.push({ orderId: id, method, amount: total, at: closed });
    }
  }

  // Mesas ocupadas ahora mismo: lo que se ve al abrir el POS.
  const LIVE: { code: string; status: string; mins: number; ticket: 'PENDING' | 'PREPARING' | 'READY' | 'SERVED' }[] = [
    { code: 'M-2', status: 'PREPARING', mins: 8, ticket: 'PENDING' },
    { code: 'M-5', status: 'PREPARING', mins: 18, ticket: 'PREPARING' },
    { code: 'T-01', status: 'ON_TABLE', mins: 35, ticket: 'SERVED' },
    { code: 'M-7', status: 'PAYMENT', mins: 55, ticket: 'SERVED' },
  ];
  const tickets: Prisma.KitchenTicketCreateManyInput[] = [];
  const ticketItems: Prisma.KitchenTicketItemCreateManyInput[] = [];
  for (const live of LIVE) {
    const table = tables.find((x) => x.code === live.code)!;
    const id = `${ctx.tenantId}-ord-live-${live.code}`;
    const opened = addMin(now, -live.mins);
    const lines = buildOrderLines(Math.min(table.seats, rnd.int(2, 4)));
    orders.push({ id, ...t, tableId: table.id, terminalId: TERMINAL, waiterId: rnd.pick(waiters), status: 'OPEN', createdAt: opened });
    for (const l of lines) {
      items.push({ orderId: id, productId: l.p.id, lineKey: l.p.id, name: l.p.name, priceCOP: l.p.price, unitCostCOP: l.p.cost, qty: l.qty, sentQty: l.qty, addedAt: opened });
    }
    const ticketId = `${id}-ticket`;
    const sent = addMin(opened, 2);
    tickets.push({
      id: ticketId,
      tenantId: ctx.tenantId,
      orderId: id,
      status: live.ticket,
      priority: live.code === 'M-5' ? 'urgent' : 'normal',
      sentAt: sent,
      readyAt: ['READY', 'SERVED'].includes(live.ticket) ? addMin(sent, 15) : null,
      servedAt: live.ticket === 'SERVED' ? addMin(sent, 18) : null,
    });
    for (const l of lines) {
      ticketItems.push({ ticketId, productId: l.p.id, lineKey: l.p.id, name: l.p.name, qty: l.qty, notes: rnd.chance(0.2) ? rnd.pick(['Sin cebolla', 'Término medio', 'Salsas aparte']) : null });
    }
  }

  await prisma.order.createMany({ data: orders });
  await prisma.orderItem.createMany({ data: items });
  await prisma.paymentSplit.createMany({ data: splits });
  await prisma.paymentContribution.createMany({ data: contribs });
  await prisma.paymentSplitItem.createMany({ data: splitItems });
  await prisma.kitchenTicket.createMany({ data: tickets });
  await prisma.kitchenTicketItem.createMany({ data: ticketItems });
  for (const live of LIVE) {
    await prisma.restaurantTable.update({ where: { id: `${ctx.tenantId}-table-${live.code}` }, data: { status: live.status } });
  }

  // Caja abierta hoy, con las ventas de hoy ya registradas.
  const opening = 150000;
  const session = await prisma.cashSession.create({
    data: { ...t, terminalId: TERMINAL, status: 'OPEN', openedAt: atCO(now, 0, 11, 30), openedByUserId: ctx.ownerId, openingAmount: opening, openingNote: 'Base del día' },
  });
  await prisma.cashMovement.createMany({
    data: [
      { sessionId: session.id, type: 'OPENING', method: 'cash', amount: opening, createdByUserId: ctx.ownerId, createdAt: atCO(now, 0, 11, 30) },
      ...todaySales.map((s) => ({ sessionId: session.id, type: 'SALE' as const, method: s.method, amount: s.amount, reference: s.orderId, createdByUserId: ctx.ownerId, createdAt: s.at })),
    ],
  });

  await seedExpenses(ctx, [
    { category: 'RENT', concept: 'Arriendo local', amountCOP: 2200000, dayOfMonth: 1 },
    { category: 'UTILITIES', concept: 'Luz, agua y gas', amountCOP: 420000, dayOfMonth: 15, jitter: 0.1 },
    { category: 'PAYROLL', concept: 'Quincena meseros', amountCOP: 1950000, dayOfMonth: 15 },
    { category: 'INVENTORY_PURCHASE', concept: 'Mercado proveedor carnes y panes', amountCOP: 1100000, everyDays: 7, jitter: 0.2 },
    { category: 'KITCHEN', concept: 'Desechables y empaques', amountCOP: 120000, everyDays: 10, jitter: 0.25 },
  ]);
}
