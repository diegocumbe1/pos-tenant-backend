/**
 * Reglas de los códigos de descuento (ALEX60…). Funciones puras: el servicio
 * reúne los datos y aquí se decide si el código aplica y cuánto descuenta.
 */

/** "alex 60" / " Alex60 " → "ALEX60". Solo letras, números, guion y guion bajo. */
export function normalizePromoCode(raw: string): string {
  return raw
    .trim()
    .toUpperCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Z0-9_-]/g, '');
}

export const PROMO_CODE_RE = /^[A-Z0-9_-]{3,32}$/;

export interface PromoRulesInput {
  code: string;
  percentBps: number;
  active: boolean;
  newCustomersOnly: boolean;
  termMonths: number[];
  plans: string[];
  verticals: string[];
  validFrom: Date | null;
  validUntil: Date | null;
  maxRedemptions: number | null;
}

export interface PromoCheckContext {
  now: Date;
  termMonths: number;
  plan: string;
  verticalCode: string | null;
  /** La cuenta ya tiene pagos que suman a ingresos. */
  hasPaidBefore: boolean;
  /** Usos vigentes del código (reservados + pagados), de todas las cuentas. */
  usedCount: number;
  /** Esta cuenta ya lo tiene reservado o pagado. */
  usedByTenant: boolean;
}

export type PromoCheck = { ok: true } | { ok: false; reason: string };

const PLAN_LABEL: Record<string, string> = {
  BASIC: 'Básico',
  PRO: 'Pro',
  PREMIUM: 'Premium',
};

const termLabel = (m: number) => (m === 1 ? '1 mes' : `${m} meses`);

/** ¿Aplica el código a esta cuenta y este cobro? El motivo se le muestra al admin. */
export function checkPromo(
  promo: PromoRulesInput,
  ctx: PromoCheckContext,
): PromoCheck {
  const fail = (reason: string): PromoCheck => ({ ok: false, reason });
  if (!promo.active) return fail(`El código ${promo.code} está pausado.`);
  if (promo.validFrom && ctx.now < promo.validFrom) {
    return fail(`El código ${promo.code} todavía no está vigente.`);
  }
  if (promo.validUntil && ctx.now > promo.validUntil) {
    return fail(`El código ${promo.code} venció.`);
  }
  if (ctx.usedByTenant) {
    return fail(`Esta cuenta ya usó el código ${promo.code}.`);
  }
  if (promo.maxRedemptions !== null && ctx.usedCount >= promo.maxRedemptions) {
    return fail(`El código ${promo.code} ya alcanzó su tope de usos.`);
  }
  if (promo.newCustomersOnly && ctx.hasPaidBefore) {
    return fail(
      `El código ${promo.code} es solo para clientes nuevos y esta cuenta ya tiene pagos.`,
    );
  }
  if (
    promo.termMonths.length > 0 &&
    !promo.termMonths.includes(ctx.termMonths)
  ) {
    return fail(
      `El código ${promo.code} aplica solo a ${promo.termMonths.map(termLabel).join(', ')}.`,
    );
  }
  if (promo.plans.length > 0 && !promo.plans.includes(ctx.plan)) {
    return fail(
      `El código ${promo.code} aplica solo al plan ${promo.plans.map((p) => PLAN_LABEL[p] ?? p).join(', ')}.`,
    );
  }
  if (
    promo.verticals.length > 0 &&
    (!ctx.verticalCode || !promo.verticals.includes(ctx.verticalCode))
  ) {
    return fail(`El código ${promo.code} no aplica a este tipo de negocio.`);
  }
  return { ok: true };
}

/** Descuento sobre la base de la tabla. Redondeo a peso; nunca deja el cobro en 0. */
export function applyPromoPercent(
  baseAmount: number,
  percentBps: number,
): { discount: number; amount: number } {
  const discount = Math.min(
    baseAmount - 1,
    Math.round((baseAmount * percentBps) / 10_000),
  );
  return {
    discount: Math.max(0, discount),
    amount: baseAmount - Math.max(0, discount),
  };
}

/** "Código ALEX60 (−60%)". Va al motivo del cobro, del pago y del comprobante. */
export function promoReason(code: string, percentBps: number): string {
  const pct = percentBps / 100;
  return `Código ${code} (−${Number.isInteger(pct) ? pct : pct.toFixed(1)}%)`;
}
