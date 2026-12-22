/**
 * Motor de precios de promociones (docs/PLAN_COMBOS_Y_PROMOCIONES_RESTAURANTE.md §3.2).
 *
 * Funciones puras, sin Prisma ni Nest: la misma lógica vive copiada en el
 * frontend (verticals/restaurant/utils/promotion-pricing.ts) para que el POS
 * muestre exactamente el precio que el backend va a cobrar. Si cambias algo
 * aquí, cámbialo allá.
 *
 * Reglas:
 * - Vigente = activa, dentro de startsOn..endsOn (día Colombia, ambos incluidos)
 *   y, si tiene días de la semana, hoy es uno de ellos. Una promoción con días
 *   de la semana no aplica si el plan no los permite.
 * - Aplica a un producto si lo nombra a él o a su categoría.
 * - Si coinciden varias, decide lo que el dueño eligió para cada par
 *   (KEEP_A / KEEP_B / BOTH). Un par sin decisión cobra el menor precio.
 * - "Ambas" se aplica en orden fijo: precio fijo → valor menos → porcentajes
 *   encadenados → redondeo hacia abajo al múltiplo de `roundTo` (50 en COP).
 *   Nunca baja de 0 ni sube del precio normal.
 */

export const PROMOTION_DISCOUNT_TYPES = [
  'PERCENT',
  'FIXED_PRICE',
  'AMOUNT_OFF',
] as const;
export type PromotionDiscountType = (typeof PROMOTION_DISCOUNT_TYPES)[number];

export const CONFLICT_RESOLUTIONS = ['KEEP_A', 'KEEP_B', 'BOTH'] as const;
export type ConflictResolution = (typeof CONFLICT_RESOLUTIONS)[number];

/** Moneda mínima por moneda: el precio con promoción se redondea hacia abajo a este múltiplo. */
export const PRICE_ROUNDING: Record<string, number> = { COP: 50 };

export interface PromotionRule {
  id: string;
  name: string;
  isActive: boolean;
  discountType: PromotionDiscountType;
  discountValue: number;
  /** 'YYYY-MM-DD' día Colombia; null = sin límite. */
  startsOn: string | null;
  endsOn: string | null;
  /** 0=domingo … 6=sábado; vacío = todos los días. */
  weekdays: number[];
  productIds: string[];
  categoryIds: string[];
}

export interface PromotionConflictRule {
  /** Par ordenado: aId < bId. */
  aId: string;
  bId: string;
  resolution: ConflictResolution;
}

export interface PricedProduct {
  id: string;
  categoryId: string | null;
  priceCOP: number;
}

export interface PromotionPrice {
  /** Precio a cobrar con las promociones que aplican. */
  priceCOP: number;
  /** Precio normal del producto. */
  listPriceCOP: number;
  applied: { id: string; name: string }[];
}

/** Día de la semana (0=domingo) de un día 'YYYY-MM-DD'. */
export function weekdayOf(day: string): number {
  return new Date(`${day}T12:00:00Z`).getUTCDay();
}

/** Par ordenado para guardar y buscar la decisión de un cruce. */
export function conflictKey(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a];
}

/** ¿La promoción rige ese día? */
export function isPromotionOnDay(
  promo: PromotionRule,
  day: string,
  weekdaysAllowed: boolean,
): boolean {
  if (!promo.isActive) return false;
  if (promo.startsOn && day < promo.startsOn) return false;
  if (promo.endsOn && day > promo.endsOn) return false;
  if (promo.weekdays.length > 0) {
    if (!weekdaysAllowed) return false;
    if (!promo.weekdays.includes(weekdayOf(day))) return false;
  }
  return true;
}

export function promotionTargets(
  promo: Pick<PromotionRule, 'productIds' | 'categoryIds'>,
  product: Pick<PricedProduct, 'id' | 'categoryId'>,
): boolean {
  return (
    promo.productIds.includes(product.id) ||
    (!!product.categoryId && promo.categoryIds.includes(product.categoryId))
  );
}

/** Precio tras aplicar todas las promociones dadas, en el orden fijo. */
export function stackPrice(
  listPriceCOP: number,
  promos: Pick<PromotionRule, 'discountType' | 'discountValue'>[],
  roundTo = PRICE_ROUNDING.COP,
): number {
  if (promos.length === 0) return listPriceCOP;

  const fixed = promos
    .filter((p) => p.discountType === 'FIXED_PRICE')
    .map((p) => p.discountValue)
    // Un precio fijo por encima del normal no es descuento: se ignora.
    .filter((v) => v < listPriceCOP);
  let price = fixed.length > 0 ? Math.min(...fixed) : listPriceCOP;

  for (const p of promos) {
    if (p.discountType === 'AMOUNT_OFF') price -= p.discountValue;
  }
  for (const p of promos) {
    if (p.discountType === 'PERCENT') {
      price = price * (1 - Math.min(100, Math.max(0, p.discountValue)) / 100);
    }
  }

  const step = roundTo > 0 ? roundTo : 1;
  price = Math.floor(price / step) * step;
  return Math.min(listPriceCOP, Math.max(0, price));
}

/**
 * De las promociones que coinciden en un producto, cuáles se cobran según lo
 * que decidió el dueño para cada par. Recorre los pares en orden estable hasta
 * que nadie más sale.
 */
export function pickPromotions(
  candidates: PromotionRule[],
  conflicts: PromotionConflictRule[],
  listPriceCOP: number,
  roundTo = PRICE_ROUNDING.COP,
): PromotionRule[] {
  const decisions = new Map(
    conflicts.map((c) => [`${c.aId}|${c.bId}`, c.resolution]),
  );
  const kept = [...candidates].sort((x, y) => (x.id < y.id ? -1 : 1));

  let changed = true;
  while (changed) {
    changed = false;
    outer: for (let i = 0; i < kept.length; i++) {
      for (let j = i + 1; j < kept.length; j++) {
        const a = kept[i];
        const b = kept[j];
        const decision = decisions.get(`${a.id}|${b.id}`);
        if (decision === 'BOTH') continue;
        let drop: number;
        if (decision === 'KEEP_A') drop = j;
        else if (decision === 'KEEP_B') drop = i;
        else {
          // Sin decisión: se queda la que deja el menor precio.
          const priceA = stackPrice(listPriceCOP, [a], roundTo);
          const priceB = stackPrice(listPriceCOP, [b], roundTo);
          drop = priceA <= priceB ? j : i;
        }
        kept.splice(drop, 1);
        changed = true;
        break outer;
      }
    }
  }
  return kept;
}

/** Precio con promoción de un producto ese día; null = no hay promoción que aplique. */
export function priceWithPromotions(
  product: PricedProduct,
  promotions: PromotionRule[],
  conflicts: PromotionConflictRule[],
  options: { day: string; weekdaysAllowed: boolean; roundTo?: number },
): PromotionPrice | null {
  const roundTo = options.roundTo ?? PRICE_ROUNDING.COP;
  const candidates = promotions.filter(
    (p) =>
      isPromotionOnDay(p, options.day, options.weekdaysAllowed) &&
      promotionTargets(p, product),
  );
  if (candidates.length === 0) return null;

  const applied = pickPromotions(
    candidates,
    conflicts,
    product.priceCOP,
    roundTo,
  );
  const priceCOP = stackPrice(product.priceCOP, applied, roundTo);
  if (priceCOP >= product.priceCOP) return null;
  return {
    priceCOP,
    listPriceCOP: product.priceCOP,
    applied: applied.map((p) => ({ id: p.id, name: p.name })),
  };
}

/** Promociones que comparten al menos un producto (directo o por categoría). */
export function sharedProductIds(
  a: Pick<PromotionRule, 'productIds' | 'categoryIds'>,
  b: Pick<PromotionRule, 'productIds' | 'categoryIds'>,
  products: Pick<PricedProduct, 'id' | 'categoryId'>[],
): string[] {
  return products
    .filter(
      (product) => promotionTargets(a, product) && promotionTargets(b, product),
    )
    .map((product) => product.id);
}

/** ¿Los rangos de fechas y días de la semana de dos promociones se tocan? */
export function promotionCalendarsOverlap(
  a: Pick<PromotionRule, 'startsOn' | 'endsOn' | 'weekdays'>,
  b: Pick<PromotionRule, 'startsOn' | 'endsOn' | 'weekdays'>,
): boolean {
  const start = [a.startsOn, b.startsOn].filter(Boolean).sort().pop() ?? null;
  const ends = [a.endsOn, b.endsOn].filter(Boolean).sort();
  const end = ends.length > 0 ? ends[0] : null;
  if (start && end && start > end) return false;
  if (a.weekdays.length > 0 && b.weekdays.length > 0) {
    return a.weekdays.some((d) => b.weekdays.includes(d));
  }
  return true;
}
