import {
  commissionBase,
  commissionCOP,
  planDiscounts,
} from './retail-commissions';

const total = (rows: Array<{ amountCOP: number }>) =>
  rows.reduce((sum, row) => sum + row.amountCOP, 0);

describe('planDiscounts', () => {
  // Las tres liquidaciones de Diana Jovel con el 10 %.
  const pending = [
    { saleId: '105', amountCOP: 35_500 },
    { saleId: '108', amountCOP: 15_300 },
    { saleId: '113', amountCOP: 18_400 },
  ];
  const debts = [
    { saleId: '105', balanceCOP: 74_000 },
    { saleId: '108', balanceCOP: 9_000 },
    { saleId: '113', balanceCOP: 47_000 },
  ];

  it('descuenta de su propia venta y el sobrante de la deuda más antigua', () => {
    const plan = planDiscounts(pending, debts);
    expect(total(plan)).toBe(69_200);
    expect(plan).toContainEqual({
      commissionSaleId: '108',
      targetSaleId: '105',
      amountCOP: 6_300,
    });
  });

  it('nunca descuenta más de lo que debe una venta', () => {
    const plan = planDiscounts(pending, debts);
    for (const debt of debts) {
      expect(
        total(plan.filter((row) => row.targetSaleId === debt.saleId)),
      ).toBeLessThanOrEqual(debt.balanceCOP);
    }
  });

  it('sin deuda no descuenta nada: queda pendiente', () => {
    expect(planDiscounts(pending, [])).toEqual([]);
  });
});

describe('commissionBase', () => {
  const sale = {
    subtotalCOP: 100_000,
    discountCOP: 15_000,
    items: [
      { totalCOP: 60_000, locationId: 'a' },
      { totalCOP: 40_000, locationId: 'b' },
    ],
    commissionDiscounts: [{ amountCOP: 10_000 }],
  };

  it('resta el descuento normal pero no la ganancia ya descontada', () => {
    expect(commissionBase(sale)).toBe(95_000);
  });

  it('con bodegas, solo cuenta lo que salió de ellas', () => {
    expect(commissionBase(sale, ['a'])).toBe(57_000);
  });

  it('48.000 es el 10 % de 480.000', () => {
    expect(commissionCOP(480_000, 10)).toBe(48_000);
  });
});
