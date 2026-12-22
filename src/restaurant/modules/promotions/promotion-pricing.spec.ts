import {
  isPromotionOnDay,
  pickPromotions,
  priceWithPromotions,
  promotionCalendarsOverlap,
  stackPrice,
  weekdayOf,
  type PromotionRule,
} from './promotion-pricing';

function promo(overrides: Partial<PromotionRule>): PromotionRule {
  return {
    id: 'p1',
    name: 'Promo',
    isActive: true,
    discountType: 'PERCENT',
    discountValue: 10,
    startsOn: null,
    endsOn: null,
    weekdays: [],
    productIds: ['burger'],
    categoryIds: [],
    ...overrides,
  };
}

const burger = { id: 'burger', categoryId: 'cat-burgers', priceCOP: 25_000 };

describe('promotion-pricing', () => {
  describe('vigencia', () => {
    const navidad = promo({ startsOn: '2026-12-20', endsOn: '2027-01-20' });

    it('incluye el primer y el último día', () => {
      expect(isPromotionOnDay(navidad, '2026-12-20', true)).toBe(true);
      expect(isPromotionOnDay(navidad, '2027-01-20', true)).toBe(true);
    });

    it('no rige un día antes ni un día después', () => {
      expect(isPromotionOnDay(navidad, '2026-12-19', true)).toBe(false);
      expect(isPromotionOnDay(navidad, '2027-01-21', true)).toBe(false);
    });

    it('una pausada no rige', () => {
      expect(
        isPromotionOnDay({ ...navidad, isActive: false }, '2026-12-25', true),
      ).toBe(false);
    });

    it('días de la semana: solo esos días y solo si el plan los permite', () => {
      // 2026-12-23 es miércoles.
      expect(weekdayOf('2026-12-23')).toBe(3);
      const miercoles = promo({ weekdays: [3] });
      expect(isPromotionOnDay(miercoles, '2026-12-23', true)).toBe(true);
      expect(isPromotionOnDay(miercoles, '2026-12-24', true)).toBe(false);
      expect(isPromotionOnDay(miercoles, '2026-12-23', false)).toBe(false);
    });
  });

  describe('stackPrice', () => {
    it('porcentaje redondea hacia abajo al múltiplo de 50', () => {
      // 25.990 × 0,85 = 22.091,5 → 22.050
      expect(stackPrice(25_990, [promo({ discountValue: 15 })])).toBe(22_050);
    });

    it('precio fijo por encima del normal se ignora', () => {
      expect(
        stackPrice(20_000, [
          promo({ discountType: 'FIXED_PRICE', discountValue: 22_000 }),
        ]),
      ).toBe(20_000);
    });

    it('ambas: precio fijo → valor menos → porcentaje', () => {
      const price = stackPrice(30_000, [
        promo({ discountType: 'PERCENT', discountValue: 10 }),
        promo({ discountType: 'AMOUNT_OFF', discountValue: 2_000 }),
        promo({ discountType: 'FIXED_PRICE', discountValue: 25_000 }),
      ]);
      // (25.000 − 2.000) × 0,9 = 20.700
      expect(price).toBe(20_700);
    });

    it('nunca baja de 0', () => {
      expect(
        stackPrice(5_000, [
          promo({ discountType: 'AMOUNT_OFF', discountValue: 9_000 }),
        ]),
      ).toBe(0);
    });
  });

  describe('cruces', () => {
    const a = promo({ id: 'a', name: '10%', discountValue: 10 });
    const b = promo({
      id: 'b',
      name: '$5.000 menos',
      discountType: 'AMOUNT_OFF',
      discountValue: 5_000,
    });

    it('sin decisión se cobra el menor precio', () => {
      expect(pickPromotions([a, b], [], 25_000).map((p) => p.id)).toEqual([
        'b',
      ]);
    });

    it('respeta KEEP_A, KEEP_B y BOTH', () => {
      expect(
        pickPromotions(
          [a, b],
          [{ aId: 'a', bId: 'b', resolution: 'KEEP_A' }],
          25_000,
        ).map((p) => p.id),
      ).toEqual(['a']);
      expect(
        pickPromotions(
          [a, b],
          [{ aId: 'a', bId: 'b', resolution: 'KEEP_B' }],
          25_000,
        ).map((p) => p.id),
      ).toEqual(['b']);
      expect(
        pickPromotions(
          [a, b],
          [{ aId: 'a', bId: 'b', resolution: 'BOTH' }],
          25_000,
        ).map((p) => p.id),
      ).toEqual(['a', 'b']);
    });

    it('ambas aplicadas dan el precio encadenado', () => {
      const price = priceWithPromotions(
        burger,
        [a, b],
        [{ aId: 'a', bId: 'b', resolution: 'BOTH' }],
        {
          day: '2026-12-21',
          weekdaysAllowed: true,
        },
      );
      // (25.000 − 5.000) × 0,9 = 18.000
      expect(price).toEqual({
        priceCOP: 18_000,
        listPriceCOP: 25_000,
        applied: [
          { id: 'a', name: '10%' },
          { id: 'b', name: '$5.000 menos' },
        ],
      });
    });

    it('calendarios que no se tocan no son cruce', () => {
      expect(
        promotionCalendarsOverlap(
          promo({ endsOn: '2026-12-10' }),
          promo({ startsOn: '2026-12-11' }),
        ),
      ).toBe(false);
      expect(
        promotionCalendarsOverlap(
          promo({ weekdays: [3] }),
          promo({ weekdays: [5] }),
        ),
      ).toBe(false);
      expect(
        promotionCalendarsOverlap(
          promo({ weekdays: [3] }),
          promo({ startsOn: '2026-12-01' }),
        ),
      ).toBe(true);
    });
  });

  it('aplica por categoría y no toca productos sin promoción', () => {
    const porCategoria = promo({
      productIds: [],
      categoryIds: ['cat-burgers'],
    });
    const opts = { day: '2026-12-21', weekdaysAllowed: true };
    expect(
      priceWithPromotions(burger, [porCategoria], [], opts)?.priceCOP,
    ).toBe(22_500);
    expect(
      priceWithPromotions(
        { ...burger, id: 'soda', categoryId: 'drinks' },
        [porCategoria],
        [],
        opts,
      ),
    ).toBeNull();
  });
});
