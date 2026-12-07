/**
 * QUÉ PRODUCTO PAGÓ CADA ABONO.
 *
 * Una venta fiada se paga por partes y la pregunta del negocio es por producto:
 * "¿el kit ya quedó pago?", "¿cuánto me ha entrado de las velas este mes?". Este
 * módulo responde eso con una sola regla, la misma para el estado de cuenta,
 * la bandeja de cobros y Finanzas:
 *
 * 1. LA MERCANCÍA DE CADA LÍNEA es su total menos su parte del descuento de la
 *    venta (prorrateado con el truco acumulativo: las partes suman EXACTO el
 *    descuento). El flete no es de ningún producto.
 * 2. CADA ABONO trae su parte del flete (en proporción a lo que paga, igual que
 *    el resumen de ventas) y el resto es mercancía.
 * 3. LO ASIGNADO MANDA. Si el negocio dijo "estos 20.000 son del kit y de una
 *    mantequilla", esas líneas quedan reservadas con esa plata, sin importar el
 *    orden de los abonos.
 * 4. LO QUE NO SE ASIGNÓ se reparte, abono por abono en orden de fecha, en
 *    proporción a lo que cada línea todavía tiene libre. Es la respuesta neutra:
 *    no inventa que el cliente pagó primero un producto que otro.
 *
 * Es una función pura y recalcula todo cada vez: asignar hoy un abono viejo
 * mueve la proporción de los demás, y eso está bien —es la mejor información
 * disponible—. No se guarda ningún resultado, solo las asignaciones explícitas.
 */

export interface AllocationLine {
  id: string;
  /** Total de la línea ANTES del descuento de la venta. */
  totalCOP: number;
}

export interface AllocationPayment {
  id: string;
  amountCOP: number;
  /** Solo abonos vigentes: un anulado no pagó nada. */
  allocations: Array<{ saleItemId: string; amountCOP: number }>;
}

export interface AllocationSale {
  totalCOP: number;
  discountCOP: number;
  shippingCOP: number;
  items: AllocationLine[];
  /** Vigentes y en orden de pago (paidAt asc). */
  payments: AllocationPayment[];
}

export interface LineSplit {
  /** Lo que vale la línea en mercancía, ya con su parte del descuento. */
  netCOP: number;
  /** Lo pagado de la línea (asignado + proporcional). */
  paidCOP: number;
  /** De eso, cuánto fue asignado a mano. */
  allocatedCOP: number;
  balanceCOP: number;
}

export interface SaleSplit {
  lines: Map<string, LineSplit>;
  /** Por abono: cuánto fue a cada línea. */
  byPayment: Map<string, Map<string, number>>;
  /** Por abono: la parte que fue flete. */
  shippingByPayment: Map<string, number>;
}

/** Reparte `amount` en proporción a `weights` sin perder pesos por redondeo. */
export function proportional(amount: number, weights: number[]): number[] {
  const total = weights.reduce((sum, w) => sum + Math.max(0, w), 0);
  if (total <= 0 || amount === 0) return weights.map(() => 0);
  let running = 0;
  return weights.map((w) => {
    const before = running;
    running += Math.max(0, w);
    return (
      Math.round((amount * running) / total) -
      Math.round((amount * before) / total)
    );
  });
}

/** Mercancía de cada línea: su total menos su parte del descuento de la venta. */
export function lineNets(sale: Pick<AllocationSale, 'discountCOP' | 'items'>) {
  const shares = proportional(
    sale.discountCOP,
    sale.items.map((item) => item.totalCOP),
  );
  return new Map(
    sale.items.map((item, i) => [item.id, item.totalCOP - shares[i]]),
  );
}

/** La parte de flete de cada abono, en proporción a lo que paga. */
export function shippingShares(
  sale: Pick<AllocationSale, 'totalCOP' | 'shippingCOP' | 'payments'>,
): Map<string, number> {
  const out = new Map<string, number>();
  if (sale.shippingCOP <= 0 || sale.totalCOP <= 0) {
    for (const p of sale.payments) out.set(p.id, 0);
    return out;
  }
  let paid = 0;
  for (const p of sale.payments) {
    const before = Math.min(paid, sale.totalCOP);
    paid += p.amountCOP;
    const after = Math.min(paid, sale.totalCOP);
    out.set(
      p.id,
      Math.round((sale.shippingCOP * after) / sale.totalCOP) -
        Math.round((sale.shippingCOP * before) / sale.totalCOP),
    );
  }
  return out;
}

export function splitSalePayments(sale: AllocationSale): SaleSplit {
  const nets = lineNets(sale);
  const shipping = shippingShares(sale);
  const ids = sale.items.map((item) => item.id);

  const allocated = new Map<string, number>(ids.map((id) => [id, 0]));
  const byPayment = new Map<string, Map<string, number>>();
  const explicitOf = new Map<string, number>();

  // 1) Lo asignado a mano, topado por lo que vale cada línea y por la
  //    mercancía del abono (defensivo: el servicio ya lo valida).
  for (const payment of sale.payments) {
    const merch = Math.max(0, payment.amountCOP - (shipping.get(payment.id) ?? 0));
    const mine = new Map<string, number>();
    let used = 0;
    for (const row of payment.allocations) {
      if (!nets.has(row.saleItemId)) continue; // línea que ya no existe
      const room = Math.max(
        0,
        (nets.get(row.saleItemId) ?? 0) - (allocated.get(row.saleItemId) ?? 0),
      );
      const take = Math.min(row.amountCOP, room, merch - used);
      if (take <= 0) continue;
      allocated.set(row.saleItemId, (allocated.get(row.saleItemId) ?? 0) + take);
      mine.set(row.saleItemId, (mine.get(row.saleItemId) ?? 0) + take);
      used += take;
    }
    byPayment.set(payment.id, mine);
    explicitOf.set(payment.id, used);
  }

  // 2) Lo libre de cada línea, y el resto de cada abono en proporción a eso.
  const free = new Map(
    ids.map((id) => [id, Math.max(0, (nets.get(id) ?? 0) - (allocated.get(id) ?? 0))]),
  );
  const paid = new Map(ids.map((id) => [id, allocated.get(id) ?? 0]));
  for (const payment of sale.payments) {
    const merch = Math.max(0, payment.amountCOP - (shipping.get(payment.id) ?? 0));
    const freeTotal = ids.reduce((sum, id) => sum + (free.get(id) ?? 0), 0);
    const rest = Math.min(Math.max(0, merch - (explicitOf.get(payment.id) ?? 0)), freeTotal);
    if (rest <= 0) continue;
    const parts = proportional(rest, ids.map((id) => free.get(id) ?? 0));
    const mine = byPayment.get(payment.id)!;
    ids.forEach((id, i) => {
      const give = Math.min(parts[i], free.get(id) ?? 0);
      if (give <= 0) return;
      free.set(id, (free.get(id) ?? 0) - give);
      paid.set(id, (paid.get(id) ?? 0) + give);
      mine.set(id, (mine.get(id) ?? 0) + give);
    });
  }

  const lines = new Map<string, LineSplit>();
  for (const id of ids) {
    const netCOP = nets.get(id) ?? 0;
    const paidCOP = paid.get(id) ?? 0;
    lines.set(id, {
      netCOP,
      paidCOP,
      allocatedCOP: allocated.get(id) ?? 0,
      balanceCOP: Math.max(0, netCOP - paidCOP),
    });
  }
  return { lines, byPayment, shippingByPayment: shipping };
}

/**
 * Valida lo que se quiere asignar a UN abono antes de guardarlo.
 *
 * `others` son los demás abonos vigentes de la venta (sin este). Devuelve el
 * mensaje de error o null. Las reglas: líneas de esta venta, sin repetir, cada
 * una con no más de lo que le queda sin asignar, y el total no más que la
 * mercancía del abono (la parte de flete no se le puede asignar a un producto).
 */
export function validateAllocations(input: {
  sale: Pick<AllocationSale, 'discountCOP' | 'items' | 'totalCOP' | 'shippingCOP'>;
  others: AllocationPayment[];
  amountCOP: number;
  allocations: Array<{ saleItemId: string; amountCOP: number }>;
  itemName: (id: string) => string;
}): string | null {
  const nets = lineNets(input.sale);
  const seen = new Set<string>();
  let sum = 0;
  for (const row of input.allocations) {
    if (!nets.has(row.saleItemId)) return 'Ese producto no es de esta venta';
    if (seen.has(row.saleItemId)) return 'Hay un producto repetido en el abono';
    seen.add(row.saleItemId);
    if (row.amountCOP <= 0) return 'Cada producto marcado debe llevar un valor';
    const taken = input.others.reduce(
      (acc, p) =>
        acc +
        p.allocations
          .filter((a) => a.saleItemId === row.saleItemId)
          .reduce((s, a) => s + a.amountCOP, 0),
      0,
    );
    const room = (nets.get(row.saleItemId) ?? 0) - taken;
    if (row.amountCOP > room) {
      return `${input.itemName(row.saleItemId)} solo tiene ${room} por asignar`;
    }
    sum += row.amountCOP;
  }
  const shippingPart =
    input.sale.totalCOP > 0
      ? Math.round((input.sale.shippingCOP * input.amountCOP) / input.sale.totalCOP)
      : 0;
  if (sum > input.amountCOP - shippingPart) {
    return shippingPart > 0
      ? `Lo asignado (${sum}) supera lo que el abono paga de productos (${input.amountCOP - shippingPart}); el resto es flete`
      : `Lo asignado (${sum}) supera el abono (${input.amountCOP})`;
  }
  return null;
}
