import { Prisma } from '@prisma/client';
import { stackPrice } from '../../restaurant/modules/promotions/promotion-pricing';
import { SERVICE_METHOD } from '../../restaurant/modules/orders/service-payment';
import {
  addMin,
  atCO,
  CO_OFFSET_MS,
  dayCO,
  todayCO,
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

/**
 * Insumos con su precio de compra. Se archivan en la categoría de la carta donde
 * más se usan (la pantalla de ingredientes usa las mismas categorías).
 * `por` = cuántas unidades de receta trae 1 unidad de compra.
 */
type Insumo = {
  key: string;
  name: string;
  cat: string;
  compra: 'kg' | 'L' | 'package' | 'unit';
  receta: 'g' | 'ml' | 'unit';
  por: number;
  precio: number;
  proveedor: string;
};
const INSUMOS: Insumo[] = [
  { key: 'carne', name: 'Carne de res molida', cat: 'Hamburguesas', compra: 'kg', receta: 'g', por: 1000, precio: 26000, proveedor: 'Carnes El Llano' },
  { key: 'pan', name: 'Pan de hamburguesa', cat: 'Hamburguesas', compra: 'package', receta: 'unit', por: 12, precio: 9600, proveedor: 'Panadería La Espiga' },
  { key: 'queso', name: 'Queso tajado', cat: 'Hamburguesas', compra: 'package', receta: 'unit', por: 20, precio: 14000, proveedor: 'Lácteos del Valle' },
  { key: 'tocineta', name: 'Tocineta ahumada', cat: 'Hamburguesas', compra: 'kg', receta: 'g', por: 1000, precio: 36000, proveedor: 'Carnes El Llano' },
  { key: 'verduras', name: 'Lechuga, tomate y cebolla', cat: 'Hamburguesas', compra: 'kg', receta: 'g', por: 1000, precio: 6000, proveedor: 'Plaza de mercado' },
  { key: 'salsas', name: 'Salsas de la casa', cat: 'Hamburguesas', compra: 'L', receta: 'ml', por: 1000, precio: 16000, proveedor: 'Distribuidora Fruco' },
  { key: 'pollo', name: 'Pechuga de pollo', cat: 'Grill', compra: 'kg', receta: 'g', por: 1000, precio: 19000, proveedor: 'Pollos La Granja' },
  { key: 'churrasco', name: 'Carne para churrasco', cat: 'Grill', compra: 'kg', receta: 'g', por: 1000, precio: 38000, proveedor: 'Carnes El Llano' },
  { key: 'pan-perro', name: 'Pan de perro', cat: 'Perros', compra: 'package', receta: 'unit', por: 10, precio: 7000, proveedor: 'Panadería La Espiga' },
  { key: 'salchicha', name: 'Salchicha americana', cat: 'Perros', compra: 'package', receta: 'unit', por: 10, precio: 12000, proveedor: 'Carnes El Llano' },
  { key: 'papas', name: 'Papa a la francesa', cat: 'Salchipapas', compra: 'kg', receta: 'g', por: 1000, precio: 9000, proveedor: 'Congelados Andinos' },
  { key: 'aceite', name: 'Aceite para freír', cat: 'Salchipapas', compra: 'L', receta: 'ml', por: 1000, precio: 9000, proveedor: 'Plaza de mercado' },
  { key: 'limon', name: 'Limón tahití', cat: 'Limonadas', compra: 'kg', receta: 'g', por: 1000, precio: 5000, proveedor: 'Plaza de mercado' },
  { key: 'azucar', name: 'Azúcar', cat: 'Limonadas', compra: 'kg', receta: 'g', por: 1000, precio: 4400, proveedor: 'Plaza de mercado' },
  { key: 'coco', name: 'Crema de coco', cat: 'Limonadas', compra: 'L', receta: 'ml', por: 1000, precio: 22000, proveedor: 'Distribuidora Fruco' },
  { key: 'pulpa', name: 'Pulpa de fruta', cat: 'Bebidas', compra: 'kg', receta: 'g', por: 1000, precio: 12000, proveedor: 'Plaza de mercado' },
  { key: 'gaseosa', name: 'Gaseosa 400 ml', cat: 'Bebidas', compra: 'package', receta: 'unit', por: 24, precio: 45600, proveedor: 'Distribuidora Postobón' },
  { key: 'agua', name: 'Agua sin gas', cat: 'Bebidas', compra: 'package', receta: 'unit', por: 24, precio: 26400, proveedor: 'Distribuidora Postobón' },
  { key: 'cerveza', name: 'Cerveza nacional', cat: 'Cervezas', compra: 'package', receta: 'unit', por: 30, precio: 75000, proveedor: 'Distribuidora Bavaria' },
  { key: 'artesanal', name: 'Cerveza artesanal', cat: 'Cervezas', compra: 'package', receta: 'unit', por: 6, precio: 36000, proveedor: 'Cervecería Artesanal 3 Cordilleras' },
];

/** Receta de cada plato: [insumo, cantidad en unidad de receta]. */
const RECETAS: Record<string, [string, number][]> = {
  'Hamburguesa clásica': [['pan', 1], ['carne', 120], ['queso', 1], ['verduras', 60], ['salsas', 30], ['papas', 120], ['aceite', 20]],
  'Hamburguesa doble carne': [['pan', 1], ['carne', 240], ['queso', 2], ['verduras', 60], ['salsas', 30], ['papas', 120], ['aceite', 20]],
  'Hamburguesa pollo crispy': [['pan', 1], ['pollo', 150], ['queso', 1], ['verduras', 60], ['salsas', 30], ['papas', 120], ['aceite', 40]],
  'Hamburguesa BBQ tocineta': [['pan', 1], ['carne', 130], ['tocineta', 40], ['queso', 1], ['salsas', 40], ['papas', 120], ['aceite', 20]],
  'Perro sencillo': [['pan-perro', 1], ['salchicha', 1], ['verduras', 20], ['salsas', 30], ['papas', 30]],
  'Perro especial': [['pan-perro', 1], ['salchicha', 1], ['queso', 1], ['tocineta', 25], ['verduras', 20], ['salsas', 30], ['papas', 30]],
  'Salchipapa sencilla': [['papas', 280], ['salchicha', 2], ['salsas', 40], ['aceite', 40]],
  'Salchipapa de la casa': [['papas', 320], ['salchicha', 2], ['pollo', 80], ['tocineta', 30], ['queso', 2], ['salsas', 50], ['aceite', 50]],
  'Churrasco 300 g': [['churrasco', 300], ['papas', 150], ['verduras', 80], ['aceite', 20]],
  'Pechuga a la plancha': [['pollo', 250], ['papas', 150], ['verduras', 80], ['aceite', 15]],
  'Limonada natural': [['limon', 120], ['azucar', 40]],
  'Limonada de coco': [['limon', 100], ['azucar', 30], ['coco', 80]],
  'Gaseosa 400 ml': [['gaseosa', 1]],
  'Agua sin gas': [['agua', 1]],
  'Jugo natural': [['pulpa', 150], ['azucar', 30]],
  'Cerveza nacional': [['cerveza', 1]],
  'Cerveza artesanal': [['artesanal', 1]],
  'Porción de papas': [['papas', 200], ['aceite', 30]],
  'Queso extra': [['queso', 2]],
};

/** Combos: productos de la carta con un precio propio. Van en su categoría, de primera. */
const COMBOS: { name: string; emoji: string; price: number; weight: number; items: [string, number][] }[] = [
  { name: 'Combo clásico', emoji: '🍔', price: 18000, weight: 5, items: [['Hamburguesa clásica', 1], ['Gaseosa 400 ml', 1]] },
  { name: 'Combo pareja', emoji: '💛', price: 52000, weight: 1, items: [['Hamburguesa doble carne', 2], ['Limonada natural', 2]] },
];
const COMBO_CAT = 'Combos';

/** Promoción por fechas, activa hoy: el POS y la carta muestran el precio tachado. */
const PROMO_LIMONADAS = { name: 'Limonadas con 15 %', pct: 15, desde: 3, hasta: 10 };

/** Insumos que quedan bajos hoy, para que se vea la alerta de stock. */
const QUEDAN_BAJOS = new Set(['limon', 'tocineta']);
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
  const cook = await seedStaffUser(ctx, ctx.roleIds.KITCHEN ?? waiterRole, 1, 'Cocinero');

  // Carta, con receta y costo real por plato.
  const insumo = new Map(INSUMOS.map((i) => [i.key, i]));
  /** Costo por unidad de receta (g, ml o unidad). */
  const costoReceta = (i: Insumo) => i.precio / i.por;
  type P = { id: string; name: string; price: number; cost: number; cat: string; weight: number; receta: [string, number][]; combo?: { productId: string; name: string; qty: number }[] };
  const products: P[] = [];
  const categories: Prisma.ProductCategoryCreateManyInput[] = [];
  const productRows: Prisma.ProductCreateManyInput[] = [];
  const categoryByName = new Map<string, string>();
  for (const [ci, c] of MENU.entries()) {
    const categoryId = `${ctx.tenantId}-cat-${ci}`;
    categoryByName.set(c.cat, categoryId);
    categories.push({ id: categoryId, ...t, name: c.cat, emoji: c.emoji, sortOrder: ci });
    for (const [pi, [name, price, weight]] of c.items.entries()) {
      const id = `${ctx.tenantId}-prod-${ci}-${pi}`;
      // Misma fórmula que productUnitCostCOP: suma de cantidad × costo por unidad de receta.
      const cost = Math.round(RECETAS[name].reduce((s, [k, q]) => s + q * costoReceta(insumo.get(k)!), 0));
      products.push({ id, name, price, cost, cat: c.cat, weight, receta: RECETAS[name] });
      productRows.push({ id, ...t, categoryId, name, priceCOP: price, emoji: c.emoji, sortOrder: pi });
    }
  }
  // Combos: el costo y los insumos salen de sus componentes, como en la app.
  const comboCategoryId = `${ctx.tenantId}-cat-combos`;
  categories.push({ id: comboCategoryId, ...t, name: COMBO_CAT, emoji: '🎁', sortOrder: -1 });
  const comboRows: Prisma.ProductComboItemCreateManyInput[] = [];
  for (const [ci, c] of COMBOS.entries()) {
    const id = `${ctx.tenantId}-prod-combo-${ci}`;
    const partes = c.items.map(([name, qty]) => ({ p: products.find((x) => x.name === name)!, qty }));
    products.push({
      id,
      name: c.name,
      price: c.price,
      cost: partes.reduce((s, x) => s + x.p.cost * x.qty, 0),
      cat: COMBO_CAT,
      weight: c.weight,
      receta: partes.flatMap((x) => x.p.receta.map(([k, q]): [string, number] => [k, q * x.qty])),
      combo: partes.map((x) => ({ productId: x.p.id, name: x.p.name, qty: x.qty })),
    });
    productRows.push({ id, ...t, categoryId: comboCategoryId, name: c.name, priceCOP: c.price, emoji: c.emoji, sortOrder: ci, kind: 'COMBO' });
    partes.forEach((x, i) => comboRows.push({ tenantId: ctx.tenantId, comboProductId: id, componentProductId: x.p.id, qty: x.qty, sortOrder: i }));
  }
  await prisma.productCategory.createMany({ data: categories });
  await prisma.product.createMany({ data: productRows });
  await prisma.productComboItem.createMany({ data: comboRows });
  const promoId = await seedPromociones(ctx, categoryByName);

  /** Lo que se cobró por el producto ese día: las limonadas bajan con la promoción. */
  const conPromo = (p: P, d: number) =>
    p.cat === 'Limonadas' && d <= PROMO_LIMONADAS.desde
      ? { priceCOP: stackPrice(p.price, [{ discountType: 'PERCENT', discountValue: PROMO_LIMONADAS.pct }]), listPriceCOP: p.price, promotionId: promoId, promotionName: PROMO_LIMONADAS.name }
      : { priceCOP: p.price, listPriceCOP: null, promotionId: null, promotionName: null };
  const comboJson = (p: P) => (p.combo ? (p.combo as unknown as Prisma.InputJsonValue) : undefined);

  // Lo que gasta cada venta en insumos, para reconstruir el stock día a día.
  type Consumo = { at: Date; orderId: string; key: string; qty: number; item: string };
  const consumos: Consumo[] = [];
  const consumir = (orderId: string, at: Date, lines: { p: P; qty: number }[]) => {
    for (const l of lines) {
      for (const [k, q] of l.p.receta) {
        consumos.push({ at, orderId, key: k, qty: (q * l.qty) / insumo.get(k)!.por, item: l.p.name });
      }
    }
  };
  const mains = products.filter((p) => MAIN_CATS.has(p.cat) || p.cat === COMBO_CAT);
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
  const events: Prisma.OrderEventCreateManyInput[] = [];
  /** Bitácora de la mesa: quién abrió, tomó, envió, entregó y cobró. */
  const registrar = (
    orderId: string,
    at: Date,
    type: Prisma.OrderEventCreateManyInput['type'],
    actor: { id: string; name: string; role: string },
    extra: { ticketId?: string; note?: string; metadata?: Prisma.InputJsonValue } = {},
  ) => events.push({ tenantId: ctx.tenantId, orderId, at, type, actorId: actor.id, actorName: actor.name, actorRole: actor.role, ...extra });
  const dueno = { id: ctx.ownerId, name: ctx.ownerName, role: 'OWNER' };
  const cocinero = { id: cook, name: 'Cocinero Demo 1', role: 'KITCHEN' };
  const mesero = (id: string) => ({ id, name: `Mesero Demo ${waiters.indexOf(id) + 1}`, role: 'WAITER' });
  let seq = 0;
  const nowHour = localHourCO(now);
  const ventasPorDia = new Map<number, number>();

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
      const subtotal = lines.reduce((s, l) => s + conPromo(l.p, d).priceCOP * l.qty, 0);
      // Una de cada 30 cuentas con descuento en caja, y anoche una que no se cobró.
      const servicio = d === 1 && k === 1;
      const descuento = !servicio && seq % 30 === 7 ? Math.floor((subtotal * 0.1) / 100) * 100 : 0;
      const total = subtotal - descuento;
      const waiterId = rnd.pick(waiters);
      const cost = lines.reduce((s, l) => s + l.p.cost * l.qty, 0);

      orders.push({ id, ...t, tableId: table.id, terminalId: TERMINAL, waiterId, status: 'CLOSED', totalCOP: total, costCOP: cost, createdAt: opened, closedAt: closed });
      consumir(id, addMin(opened, 2), lines);
      if (!servicio) ventasPorDia.set(d, (ventasPorDia.get(d) ?? 0) + total);
      for (const l of lines) {
        items.push({ orderId: id, productId: l.p.id, lineKey: l.p.id, name: l.p.name, ...conPromo(l.p, d), comboComponents: comboJson(l.p), unitCostCOP: l.p.cost, qty: l.qty, sentQty: l.qty, addedAt: opened });
      }

      const splitId = `${id}-split`;
      splits.push({
        id: splitId,
        tenantId: ctx.tenantId,
        orderId: id,
        totalCOP: total,
        paidAt: closed,
        discountCOP: descuento,
        discountPct: descuento ? 10 : null,
        discountReason: descuento ? 'Cliente frecuente' : null,
        discountedByUserId: descuento ? ctx.ownerId : null,
      });
      for (const l of lines) {
        splitItems.push({ splitId, productId: l.p.id, name: l.p.name, qty: l.qty, priceCOP: conPromo(l.p, d).priceCOP, unitCostCOP: l.p.cost });
      }
      const method = servicio ? SERVICE_METHOD : rnd.weighted([{ m: 'cash', weight: 72 }, { m: 'qr', weight: 18 }, { m: 'card', weight: 10 }]).m;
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

      const toma = mesero(waiterId);
      // A veces cobra o entrega otra persona: eso es lo que deja ver "Atención de la mesa".
      const entrega = rnd.chance(0.25) ? mesero(rnd.pick(waiters)) : toma;
      const cobra = servicio || descuento || rnd.chance(0.3) ? dueno : toma;
      const servida = addMin(opened, rnd.int(12, 20));
      registrar(id, opened, 'OPENED', toma);
      for (const l of lines) registrar(id, opened, 'ITEM_ADDED', toma, { metadata: { productId: l.p.id, name: l.p.name, deltaQty: l.qty } });
      registrar(id, addMin(opened, 2), 'SENT_TO_KITCHEN', toma);
      for (const l of lines) registrar(id, servida, 'ITEM_SERVED', entrega, { metadata: { lineKey: l.p.id, name: l.p.name, deltaQty: l.qty } });
      registrar(id, servida, 'ALL_SERVED', entrega);
      registrar(id, closed, 'PAYMENT_REGISTERED', cobra, {
        note: servicio ? 'Servicio (no se cobró): comida del dueño' : undefined,
        metadata: { totalCOP: total, ...(descuento ? { discountCOP: descuento } : {}) },
      });
      if (descuento) {
        registrar(id, closed, 'DISCOUNT_APPLIED', cobra, {
          note: 'Descuento de 10 %: Cliente frecuente',
          metadata: { discountCOP: descuento, discountPct: 10, reasonLabel: 'Cliente frecuente', subtotalCOP: subtotal, totalCOP: total },
        });
      }
      registrar(id, closed, 'CLOSED', cobra);
    }
  }

  // Mesas ocupadas ahora mismo: lo que se ve al abrir el POS.
  // `parcial`: ya se llevó una parte, falta el resto.
  const LIVE: { code: string; status: string; mins: number; ticket: 'PENDING' | 'PREPARING' | 'READY' | 'SERVED'; parcial?: boolean }[] = [
    { code: 'M-2', status: 'PREPARING', mins: 8, ticket: 'PENDING' },
    { code: 'M-5', status: 'PREPARING', mins: 18, ticket: 'PREPARING' },
    { code: 'M-3', status: 'PREPARING', mins: 16, ticket: 'READY' },
    { code: 'T-03', status: 'PREPARING', mins: 24, ticket: 'READY', parcial: true },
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
    const atiende = mesero(rnd.pick(waiters));
    orders.push({ id, ...t, tableId: table.id, terminalId: TERMINAL, waiterId: atiende.id, status: 'OPEN', createdAt: opened });
    registrar(id, opened, 'OPENED', atiende);
    for (const l of lines) {
      items.push({ orderId: id, productId: l.p.id, lineKey: l.p.id, name: l.p.name, ...conPromo(l.p, 0), comboComponents: comboJson(l.p), unitCostCOP: l.p.cost, qty: l.qty, sentQty: l.qty, addedAt: opened });
      registrar(id, opened, 'ITEM_ADDED', atiende, { metadata: { productId: l.p.id, name: l.p.name, deltaQty: l.qty } });
    }
    const ticketId = `${id}-ticket`;
    const sent = addMin(opened, 2);
    consumir(id, sent, lines);
    tickets.push({
      id: ticketId,
      tenantId: ctx.tenantId,
      orderId: id,
      status: live.ticket,
      priority: live.code === 'M-5' ? 'urgent' : 'normal',
      sentAt: sent,
      readyAt: ['READY', 'SERVED'].includes(live.ticket) ? addMin(sent, Math.min(13, live.mins - 3)) : null,
      servedAt: live.ticket === 'SERVED' ? addMin(sent, 18) : null,
    });
    registrar(id, sent, 'SENT_TO_KITCHEN', atiende, { ticketId });
    if (['READY', 'SERVED'].includes(live.ticket)) registrar(id, addMin(sent, Math.min(13, live.mins - 3)), 'KITCHEN_READY', cocinero, { ticketId });
    for (const [li, l] of lines.entries()) {
      const llevadas = live.ticket === 'SERVED' || (live.parcial && li === 0) ? l.qty : 0;
      if (llevadas) registrar(id, addMin(sent, Math.min(15, live.mins - 2)), 'ITEM_SERVED', atiende, { ticketId, metadata: { lineKey: l.p.id, name: l.p.name, deltaQty: llevadas } });
      ticketItems.push({ ticketId, productId: l.p.id, lineKey: l.p.id, name: l.p.name, qty: l.qty, servedQty: llevadas, comboComponents: comboJson(l.p), notes: MAIN_CATS.has(l.p.cat) && rnd.chance(0.5) ? rnd.pick(['Sin cebolla', 'Salsas aparte', 'Bien asada']) : null });
    }
  }

  await prisma.order.createMany({ data: orders });
  await prisma.orderItem.createMany({ data: items });
  await prisma.paymentSplit.createMany({ data: splits });
  await prisma.paymentContribution.createMany({ data: contribs });
  await prisma.paymentSplitItem.createMany({ data: splitItems });
  await prisma.kitchenTicket.createMany({ data: tickets });
  await prisma.kitchenTicketItem.createMany({ data: ticketItems });
  await prisma.orderEvent.createMany({ data: events });
  for (const live of LIVE) {
    await prisma.restaurantTable.update({ where: { id: `${ctx.tenantId}-table-${live.code}` }, data: { status: live.status } });
  }

  // Una reserva para más tarde: la mesa sale apartada en el plano.
  const reservada = `${ctx.tenantId}-table-M-8`;
  await prisma.reservation.create({
    data: { ...t, tableId: reservada, guestName: 'Reserva de ejemplo', partySize: 4, scheduledAt: addMin(now, 90), scheduledEnd: addMin(now, 210), occasion: 'birthday', notes: 'Traen torta: guardarla en la nevera' },
  });
  await prisma.restaurantTable.update({ where: { id: reservada }, data: { status: 'RESERVED' } });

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
    { category: 'KITCHEN', concept: 'Desechables y empaques', amountCOP: 120000, everyDays: 10, jitter: 0.25 },
  ]);

  const compraInicialId = await seedInventario(ctx, categoryByName, consumos);
  await seedNomina(ctx, [...waiters.map((id) => ({ id, base: 800000 })), { id: cook, base: 950000 }]);
  await seedInversion(ctx, compraInicialId);
  await seedMeta(ctx, ventasPorDia);
  await seedCaja(ctx);
}

/** Una promoción activa hoy (por fechas) y otra por día de la semana. Devuelve la de hoy. */
async function seedPromociones(ctx: SeedContext, categoryByName: Map<string, string>): Promise<string> {
  const { prisma, tenantId, now } = ctx;
  const dia = (d: number) => dayCO(now, d).toISOString().slice(0, 10);
  const id = `${tenantId}-promo-limonadas`;
  const perros = `${tenantId}-promo-perros`;
  const base = { tenantId, branchId: ctx.branchId, discountType: 'PERCENT', createdByUserId: ctx.ownerId };
  await prisma.promotion.createMany({
    data: [
      { ...base, id, name: PROMO_LIMONADAS.name, discountValue: PROMO_LIMONADAS.pct, startsOn: dia(PROMO_LIMONADAS.desde), endsOn: dia(-PROMO_LIMONADAS.hasta) },
      { ...base, id: perros, name: 'Martes de perros', discountValue: 20, weekdays: [2] },
    ],
  });
  await prisma.promotionTarget.createMany({
    data: [
      { tenantId, promotionId: id, categoryId: categoryByName.get('Limonadas')! },
      { tenantId, promotionId: perros, categoryId: categoryByName.get('Perros')! },
    ],
  });
  return id;
}

/** Días con cierre de caja. Hoy queda abierto, para que el visitante lo pruebe. */
const CIERRES = [5, 4, 3, 2, 1];
/** Un cierre con un faltante pequeño sin explicar: se ve cómo Lynko lo señala. */
const FALTANTE = { dia: 3, monto: 6000 };

/**
 * Efectivo y banco, con los cierres de los últimos días. Se recorre la plata en
 * orden: cada gasto sale de la cuenta que más tiene en ese momento, y lo contado
 * en cada cierre es lo que había. Así cuadra con lo que calcula Finanzas → Caja.
 */
async function seedCaja(ctx: SeedContext): Promise<void> {
  const { prisma, tenantId, branchId, now } = ctx;
  const cash = `${tenantId}-acc-cash`;
  const bank = `${tenantId}-acc-bank`;
  // Las mismas dos cuentas con las que arranca todo negocio (CashClosingsService.accounts).
  await prisma.moneyAccount.createMany({
    data: [
      { id: cash, tenantId, branchId, name: 'Efectivo', type: 'CASH', defaultForMethods: ['CASH'], sortOrder: 0 },
      { id: bank, tenantId, branchId, name: 'Banco / Transferencias', type: 'BANK', defaultForMethods: ['TRANSFER', 'CARD', 'FINANCING', 'OTHER'], sortOrder: 1 },
    ],
  });
  await prisma.capitalMovement.updateMany({ where: { tenantId }, data: { moneyAccountId: bank } });

  const [aportes, pagos, gastos] = await Promise.all([
    prisma.capitalMovement.findMany({ where: { tenantId }, select: { occurredAt: true, amountCOP: true } }),
    prisma.paymentSplit.findMany({ where: { tenantId }, select: { paidAt: true, contributions: { select: { method: true, amount: true } } } }),
    prisma.expense.findMany({ where: { tenantId }, select: { id: true, incurredAt: true, amountCOP: true } }),
  ]);
  type Paso = { at: Date; entra?: { cuenta: string; monto: number }; gasto?: { id: string; monto: number }; cierre?: number };
  const pasos: Paso[] = [
    ...aportes.map((a) => ({ at: a.occurredAt, entra: { cuenta: bank, monto: a.amountCOP } })),
    ...pagos.flatMap((p) =>
      p.contributions
        .filter((c) => c.method !== SERVICE_METHOD)
        .map((c) => ({ at: p.paidAt, entra: { cuenta: c.method === 'cash' ? cash : bank, monto: c.amount } })),
    ),
    ...gastos.map((g) => ({ at: g.incurredAt, gasto: { id: g.id, monto: g.amountCOP } })),
    // 2:45 a. m.: después de la última mesa de esa noche.
    ...CIERRES.map((d) => ({ at: atCO(now, d, 26, 45), cierre: d })).filter((c) => c.at < now),
  ].sort((a, b) => a.at.getTime() - b.at.getTime());

  const saldo = { [cash]: 0, [bank]: 0 };
  const deCuenta: Record<string, string[]> = { [cash]: [], [bank]: [] };
  for (const paso of pasos) {
    if (paso.entra) saldo[paso.entra.cuenta] += paso.entra.monto;
    if (paso.gasto) {
      const cuenta = saldo[cash] > saldo[bank] ? cash : bank;
      saldo[cuenta] -= paso.gasto.monto;
      deCuenta[cuenta].push(paso.gasto.id);
    }
    if (paso.cierre === undefined) continue;
    const esperado = { ...saldo };
    const falta = paso.cierre === FALTANTE.dia ? FALTANTE.monto : 0;
    saldo[cash] -= falta;
    const dia = dayCO(now, paso.cierre).toISOString().slice(0, 10);
    await prisma.cashClosing.create({
      data: {
        id: `${tenantId}-closing-${paso.cierre}`,
        tenantId,
        branchId,
        day: dia,
        closedAt: paso.at,
        kind: 'DAY',
        expectedTotalCOP: esperado[cash] + esperado[bank],
        countedTotalCOP: saldo[cash] + saldo[bank],
        note: falta ? 'Se contó dos veces' : null,
        userId: ctx.ownerId,
        createdAt: paso.at,
        lines: {
          create: [cash, bank].map((accountId) => ({ accountId, countedCOP: saldo[accountId], expectedSnapshotCOP: esperado[accountId] })),
        },
      },
    });
  }
  for (const cuenta of [cash, bank]) {
    await prisma.expense.updateMany({ where: { id: { in: deCuenta[cuenta] } }, data: { moneyAccountId: cuenta } });
  }
}

/** Día de compras al proveedor: cada 7 días contando desde hoy hacia atrás. */
const COMPRA_CADA = 7;

/**
 * Ingredientes con stock y su historia: una compra al arrancar, compras
 * semanales y el consumo de cada venta, en el orden en que pasaron. Cada compra
 * semanal es también el gasto de "Compra inventario" de ese día, así que
 * inventario y gastos cuadran. Devuelve el id del gasto de la compra inicial.
 */
async function seedInventario(
  ctx: SeedContext,
  categoryByName: Map<string, string>,
  consumos: { at: Date; orderId: string; key: string; qty: number; item: string }[],
): Promise<string> {
  const { prisma, now } = ctx;
  const t = { tenantId: ctx.tenantId, branchId: ctx.branchId };
  const diasCompra = Array.from({ length: ctx.days + 1 }, (_, i) => ctx.days - i).filter((d) => d % COMPRA_CADA === 0 && atCO(now, d, 10) <= now);
  const compraAt = (d: number) => atCO(now, d, 10);
  const porDiaPromedio = (key: string) =>
    consumos.filter((c) => c.key === key).reduce((s, c) => s + c.qty, 0) / (ctx.days + 1);

  type Evento = { at: Date; key: string; qty: number; tipo: 'PURCHASE' | 'CONSUMPTION'; orderId?: string; nota: string; precio?: number };
  const eventos: Evento[] = consumos.map((c) => ({ at: c.at, key: c.key, qty: -c.qty, tipo: 'CONSUMPTION', orderId: c.orderId, nota: `Consumo por venta: ${c.item}` }));

  // Cuánto comprar: lo que se va a gastar hasta la próxima compra, con 35 % de
  // colchón. La última compra deja además stock para los próximos días: unos 5,
  // o 1 en los insumos que deben verse bajos (el mínimo es de 2 días).
  // Kilos y litros se compran con un decimal; los paquetes, enteros.
  const redondeo = (i: Insumo, q: number) => (i.compra === 'package' ? Math.ceil(q) : Math.ceil(q * 10) / 10);
  const stock = new Map<string, number>(INSUMOS.map((i) => [i.key, 0]));
  const comprasPorDia = new Map<number, number>();
  for (const [n, d] of diasCompra.entries()) {
    const desde = compraAt(d);
    const hasta = n + 1 < diasCompra.length ? compraAt(diasCompra[n + 1]) : null;
    for (const i of INSUMOS) {
      const vendido = consumos
        .filter((c) => c.key === i.key && c.at >= desde && (!hasta || c.at < hasta))
        .reduce((s, c) => s + c.qty, 0);
      const bajo = QUEDAN_BAJOS.has(i.key);
      // Los que deben quedar bajos se compran casi justos, sin colchón.
      const objetivo = hasta
        ? vendido * (bajo ? 1.1 : 1.35)
        : vendido + porDiaPromedio(i.key) * (bajo ? 1 : 5);
      // Lo que queda a la hora de comprar: lo comprado menos lo consumido antes.
      const queda = eventos
        .filter((e) => e.key === i.key && e.at < desde)
        .reduce((s, e) => s + e.qty, 0);
      const comprar = redondeo(i, Math.max(0, objetivo - queda));
      if (comprar <= 0) continue;
      eventos.push({ at: desde, key: i.key, qty: comprar, tipo: 'PURCHASE', nota: d === ctx.days ? 'Compra inicial' : `Compra a ${i.proveedor}`, precio: i.precio });
      comprasPorDia.set(d, (comprasPorDia.get(d) ?? 0) + comprar * i.precio);
    }
  }
  eventos.sort((a, b) => a.at.getTime() - b.at.getTime() || (a.tipo === 'PURCHASE' ? -1 : 1));

  // Ingredientes, con el stock y el costo que dejan sus movimientos.
  const ids = new Map(INSUMOS.map((i) => [i.key, `${ctx.tenantId}-ing-${i.key}`]));
  const movimientos: Prisma.StockMovementCreateManyInput[] = [];
  for (const e of eventos) {
    const prev = stock.get(e.key)!;
    // Las compras cubren con colchón todo lo que se vende: si esto falla, cambió el cálculo de arriba.
    if (prev + e.qty < 0) throw new Error(`Stock negativo sembrando ${e.key}`);
    const next = prev + e.qty;
    stock.set(e.key, next);
    movimientos.push({
      ...t,
      ingredientId: ids.get(e.key)!,
      type: e.tipo,
      quantity: e.qty,
      unitCost: e.precio,
      previousStock: prev,
      newStock: next,
      orderId: e.orderId,
      notes: e.nota,
      createdBy: ctx.ownerId,
      createdByName: ctx.ownerName,
      createdAt: e.at,
    });
  }
  await prisma.ingredient.createMany({
    data: INSUMOS.map((i) => {
      const actual = Math.round(stock.get(i.key)! * 1000) / 1000;
      return {
        id: ids.get(i.key)!,
        ...t,
        categoryId: categoryByName.get(i.cat)!,
        name: i.name,
        purchaseUnit: i.compra,
        recipeUnit: i.receta,
        purchaseToRecipeFactor: i.compra === 'package' ? i.por : null,
        grossStockQuantity: actual,
        currentStock: actual,
        netUsableQuantity: actual * i.por,
        totalPurchaseCost: Math.round(actual * i.precio),
        grossUnitCost: i.precio,
        netUnitCost: i.precio / i.por,
        // Dos días de consumo: por debajo de eso, alerta de stock bajo.
        minStock: Math.ceil(porDiaPromedio(i.key) * 2 * 10) / 10,
        supplierName: i.proveedor,
      };
    }),
  });
  await prisma.stockMovement.createMany({ data: movimientos });
  await prisma.recipeLine.createMany({
    data: (await prisma.product.findMany({ where: { tenantId: ctx.tenantId }, select: { id: true, name: true } })).flatMap((p) =>
      (RECETAS[p.name] ?? []).map(([k, q]) => ({
        ...t,
        productId: p.id,
        ingredientId: ids.get(k)!,
        quantity: q,
        unit: insumoUnidad(k),
      })),
    ),
  });

  // El gasto de cada compra: lo mismo que entró al inventario.
  const compraInicialId = `${ctx.tenantId}-exp-compra-inicial`;
  await prisma.expense.createMany({
    data: [...comprasPorDia].map(([d, monto]) => ({
      id: d === ctx.days ? compraInicialId : `${ctx.tenantId}-exp-compra-${d}`,
      ...t,
      category: 'INVENTORY_PURCHASE',
      concept: d === ctx.days ? 'Compra inicial de insumos para abrir' : 'Compra semanal: carnes, panes, verduras y bebidas',
      amountCOP: roundTo(monto, 100),
      incurredAt: compraAt(d),
    })),
  });
  return compraInicialId;
}

const insumoUnidad = (key: string) => INSUMOS.find((i) => i.key === key)!.receta;

/**
 * Sueldo definido para cada persona del equipo y los pagos ya hechos. Cada pago
 * es también su gasto de nómina (`payexp_<movimiento>`), como lo deja la app.
 */
async function seedNomina(ctx: SeedContext, equipo: { id: string; base: number }[]): Promise<void> {
  const { prisma, now } = ctx;
  const inicio = dayCO(now, ctx.days).toISOString().slice(0, 10);
  const usuarios = await prisma.user.findMany({ where: { id: { in: [ctx.ownerId, ...equipo.map((e) => e.id)] } }, select: { id: true, name: true } });
  const nombre = new Map(usuarios.map((u) => [u.id, u.name]));
  const perfiles = [
    ...equipo.map((e) => ({ id: e.id, frecuencia: 'BIWEEKLY' as const, base: e.base })),
    { id: ctx.ownerId, frecuencia: 'MONTHLY' as const, base: 2000000 },
  ];
  await prisma.staffCompensation.createMany({
    data: perfiles.map((p) => ({
      tenantId: ctx.tenantId,
      branchId: ctx.branchId,
      staffId: p.id,
      source: 'tenant_user',
      contractType: 'FIXED' as const,
      payFrequency: p.frecuencia,
      baseAmount: p.base,
      payStartDate: inicio,
    })),
  });

  // Pagos: quincenal el 15 y el último día del mes; mensual el último día.
  const pagos: { staffId: string; amount: number; at: Date; type: 'PAYMENT' | 'ADVANCE'; note?: string }[] = [];
  for (let d = ctx.days; d >= 1; d--) {
    const dia = dayCO(now, d);
    const ultimo = dayCO(now, d - 1).getUTCDate() === 1;
    for (const p of perfiles) {
      if (ultimo || (p.frecuencia === 'BIWEEKLY' && dia.getUTCDate() === 15)) {
        pagos.push({ staffId: p.id, amount: p.base, at: atCO(now, d, 18), type: 'PAYMENT' });
      }
    }
  }
  // Un adelanto este mes, para que se vea cómo se descuenta del próximo pago.
  const adelantoDia = Math.min(3, todayCO(now).getUTCDate() - 1);
  if (adelantoDia >= 1 && equipo[1]) {
    pagos.push({ staffId: equipo[1].id, amount: 150000, at: atCO(now, adelantoDia, 17), type: 'ADVANCE', note: 'Adelanto pedido por el mesero' });
  }

  for (const [n, p] of pagos.entries()) {
    const id = `${ctx.tenantId}-ledger-${n}`;
    const staffName = nombre.get(p.staffId) ?? 'Equipo';
    const period = new Date(p.at.getTime() - CO_OFFSET_MS).toISOString().slice(0, 7);
    await prisma.staffLedgerEntry.create({
      data: { id, tenantId: ctx.tenantId, branchId: ctx.branchId, staffId: p.staffId, staffName, type: p.type, amount: p.amount, period, method: 'CASH', note: p.note ?? null, date: p.at },
    });
    await prisma.expense.create({
      data: {
        id: `payexp_${id}`,
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        category: 'PAYROLL',
        concept: `Nómina ${staffName} · ${p.type === 'ADVANCE' ? 'adelanto' : 'pago'} ${period}`,
        amountCOP: p.amount,
        incurredAt: p.at,
        sourceType: 'STAFF_LEDGER',
        sourceId: id,
        note: ['Efectivo', p.note].filter(Boolean).join(' · '),
      },
    });
  }
}

/**
 * Con cuánto arrancó el dueño (sus ahorros, para la compra inicial) y de dónde
 * salió lo demás: los gastos que vinieron después se pagaron con las ventas.
 * Sin esto, Inversión muestra todo como "compras sin explicar".
 */
async function seedInversion(ctx: SeedContext, compraInicialId: string): Promise<void> {
  const { prisma, now } = ctx;
  const compra = await prisma.expense.findUniqueOrThrow({ where: { id: compraInicialId }, select: { amountCOP: true, incurredAt: true } });
  // El aporte cubre la compra inicial y el peor momento de caja: en dos semanas
  // de historia caen el arriendo y la nómina del mes antes de que las ventas
  // alcancen. Mismo orden que la cascada: por día, primero lo que entra.
  const [ventas, gastos] = await Promise.all([
    prisma.paymentSplit.findMany({ where: { tenantId: ctx.tenantId }, select: { paidAt: true, totalCOP: true } }),
    prisma.expense.findMany({ where: { tenantId: ctx.tenantId, id: { not: compraInicialId } }, select: { incurredAt: true, amountCOP: true } }),
  ]);
  const dia = (d: Date) => new Date(d.getTime() - CO_OFFSET_MS).toISOString().slice(0, 10);
  const caja = [
    ...ventas.map((v) => ({ dia: dia(v.paidAt), entra: true, monto: v.totalCOP })),
    ...gastos.map((g) => ({ dia: dia(g.incurredAt), entra: false, monto: g.amountCOP })),
  ].sort((a, b) => a.dia.localeCompare(b.dia) || Number(b.entra) - Number(a.entra));
  let saldo = 0;
  let peor = 0;
  for (const m of caja) {
    saldo += m.entra ? m.monto : -m.monto;
    peor = Math.min(peor, saldo);
  }
  const aporte = await prisma.capitalMovement.create({
    data: {
      tenantId: ctx.tenantId,
      branchId: ctx.branchId,
      kind: 'INITIAL_CONTRIBUTION',
      amountCOP: Math.ceil((compra.amountCOP - peor + 1000000) / 500000) * 500000,
      occurredAt: atCO(now, ctx.days, 9),
      fundingSource: 'SAVINGS',
      fundingNote: 'Ahorros con los que se abrió el local',
      userId: ctx.ownerId,
    },
  });
  await prisma.capitalAllocation.create({
    data: { tenantId: ctx.tenantId, capitalMovementId: aporte.id, expenseId: compraInicialId, amountCOP: compra.amountCOP },
  });
  // Lo demás salió de lo que iban dejando las ventas (reinversión declarada).
  await prisma.$executeRaw`
    UPDATE expenses SET "fundedFromSalesCOP" = "amountCOP"
    WHERE "tenantId" = ${ctx.tenantId} AND id <> ${compraInicialId}`;
}

/** Meta de ventas del mes, un poco por encima del ritmo de la última semana. */
async function seedMeta(ctx: SeedContext, ventasPorDia: Map<number, number>): Promise<void> {
  const hoy = todayCO(ctx.now);
  const y = hoy.getUTCFullYear();
  const m = hoy.getUTCMonth() + 1;
  const semana = [1, 2, 3, 4, 5, 6, 7].reduce((s, d) => s + (ventasPorDia.get(d) ?? 0), 0);
  const diasMes = new Date(Date.UTC(y, m, 0)).getUTCDate();
  await ctx.prisma.financeGoal.create({
    data: {
      tenantId: ctx.tenantId,
      branchId: ctx.branchId,
      periodMonth: `${y}-${pad(m)}`,
      metric: 'revenue',
      targetCOP: roundTo((semana / 7) * diasMes * 1.1, 1000000),
      periodType: 'MONTHLY',
      // Igual que FinanceService.resolveGoalPeriod.
      periodStart: new Date(y, m - 1, 1, 0, 0, 0, 0),
      periodEnd: new Date(y, m, 1, 0, 0, 0, 0),
    },
  });
}
