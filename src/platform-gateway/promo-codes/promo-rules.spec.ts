import {
  applyPromoPercent,
  checkPromo,
  normalizePromoCode,
  promoReason,
  PromoCheckContext,
  PromoRulesInput,
} from './promo-rules';

const alex60: PromoRulesInput = {
  code: 'ALEX60',
  percentBps: 6000,
  active: true,
  newCustomersOnly: true,
  termMonths: [1],
  plans: [],
  verticals: [],
  validFrom: null,
  validUntil: new Date('2027-01-01T04:59:59.999Z'), // 31-dic-2026 fin del día CO
  maxRedemptions: null,
};

const ctx: PromoCheckContext = {
  now: new Date('2026-12-18T15:00:00Z'),
  termMonths: 1,
  plan: 'BASIC',
  verticalCode: 'restaurant',
  hasPaidBefore: false,
  usedCount: 0,
  usedByTenant: false,
};

describe('normalizePromoCode', () => {
  it('pasa a mayúsculas y quita espacios y tildes', () => {
    expect(normalizePromoCode(' alex 60 ')).toBe('ALEX60');
    expect(normalizePromoCode('Señor-10')).toBe('SENOR-10');
  });
});

describe('checkPromo', () => {
  it('aplica a un cliente nuevo, mensual, dentro de la vigencia', () => {
    expect(checkPromo(alex60, ctx)).toEqual({ ok: true });
  });

  it('rechaza si la cuenta ya pagó antes', () => {
    const r = checkPromo(alex60, { ...ctx, hasPaidBefore: true });
    expect(r.ok).toBe(false);
  });

  it('rechaza después del 31 de diciembre', () => {
    const r = checkPromo(alex60, {
      ...ctx,
      now: new Date('2027-01-01T06:00:00Z'),
    });
    expect(r).toEqual({ ok: false, reason: 'El código ALEX60 venció.' });
  });

  it('el último minuto del 31 de diciembre todavía vale', () => {
    const r = checkPromo(alex60, {
      ...ctx,
      now: new Date('2027-01-01T04:59:00Z'),
    });
    expect(r.ok).toBe(true);
  });

  it('rechaza otros términos', () => {
    const r = checkPromo(alex60, { ...ctx, termMonths: 6 });
    expect(r.ok).toBe(false);
  });

  it('rechaza si esta cuenta ya lo usó o se alcanzó el tope', () => {
    expect(checkPromo(alex60, { ...ctx, usedByTenant: true }).ok).toBe(false);
    expect(
      checkPromo({ ...alex60, maxRedemptions: 10 }, { ...ctx, usedCount: 10 })
        .ok,
    ).toBe(false);
  });

  it('rechaza un código pausado, otro plan u otra vertical', () => {
    expect(checkPromo({ ...alex60, active: false }, ctx).ok).toBe(false);
    expect(checkPromo({ ...alex60, plans: ['PRO'] }, ctx).ok).toBe(false);
    expect(checkPromo({ ...alex60, verticals: ['retail'] }, ctx).ok).toBe(
      false,
    );
  });
});

describe('applyPromoPercent', () => {
  it('60% sobre 69.500 = 41.700 de descuento, se cobran 27.800', () => {
    expect(applyPromoPercent(69500, 6000)).toEqual({
      discount: 41700,
      amount: 27800,
    });
  });

  it('nunca deja el cobro en 0', () => {
    expect(applyPromoPercent(69500, 10000).amount).toBe(1);
  });
});

describe('promoReason', () => {
  it('arma el motivo que ve el cliente', () => {
    expect(promoReason('ALEX60', 6000)).toBe('Código ALEX60 (−60%)');
    expect(promoReason('X', 1250)).toBe('Código X (−12.5%)');
  });
});
