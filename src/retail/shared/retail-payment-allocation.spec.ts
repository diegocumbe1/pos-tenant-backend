import {
  proportional,
  splitSalePayments,
  validateAllocations,
} from './retail-payment-allocation';

// La venta de Martha: 160.000 en siete líneas, sin descuento ni flete.
const martha = {
  totalCOP: 160_000,
  discountCOP: 0,
  shippingCOP: 0,
  items: [
    { id: 'corporal', totalCOP: 50_000 },
    { id: 'jesus', totalCOP: 40_000 },
    { id: 'navidad', totalCOP: 40_000 },
    { id: 'sandia', totalCOP: 5_000 },
    { id: 'bombombum', totalCOP: 5_000 },
    { id: 'vainilla', totalCOP: 5_000 },
    { id: 'kit', totalCOP: 15_000 },
  ],
};

describe('proportional', () => {
  it('suma exacto lo repartido', () => {
    const parts = proportional(100, [1, 1, 1]);
    expect(parts.reduce((a, b) => a + b, 0)).toBe(100);
  });
});

describe('splitSalePayments', () => {
  it('sin asignar, reparte en proporción', () => {
    const split = splitSalePayments({
      ...martha,
      payments: [{ id: 'p1', amountCOP: 16_000, allocations: [] }],
    });
    expect(split.lines.get('corporal')!.paidCOP).toBe(5_000);
    expect(split.lines.get('kit')!.paidCOP).toBe(1_500);
    const total = [...split.lines.values()].reduce((s, l) => s + l.paidCOP, 0);
    expect(total).toBe(16_000);
  });

  it('lo asignado manda: kit + una mini quedan pagos', () => {
    const split = splitSalePayments({
      ...martha,
      payments: [
        {
          id: 'p1',
          amountCOP: 20_000,
          allocations: [
            { saleItemId: 'kit', amountCOP: 15_000 },
            { saleItemId: 'sandia', amountCOP: 5_000 },
          ],
        },
      ],
    });
    expect(split.lines.get('kit')!.balanceCOP).toBe(0);
    expect(split.lines.get('sandia')!.balanceCOP).toBe(0);
    expect(split.lines.get('corporal')!.paidCOP).toBe(0);
  });

  it('un abono asignado después reserva su línea aunque otro abono viejo no asignado haya caído ahí', () => {
    const split = splitSalePayments({
      ...martha,
      payments: [
        { id: 'p1', amountCOP: 16_000, allocations: [] },
        { id: 'p2', amountCOP: 15_000, allocations: [{ saleItemId: 'kit', amountCOP: 15_000 }] },
      ],
    });
    expect(split.lines.get('kit')!.paidCOP).toBe(15_000);
    const total = [...split.lines.values()].reduce((s, l) => s + l.paidCOP, 0);
    expect(total).toBe(31_000);
    expect(split.byPayment.get('p1')!.get('kit') ?? 0).toBe(0);
  });

  it('el flete sale de cada abono en proporción y no se le asigna a productos', () => {
    const split = splitSalePayments({
      totalCOP: 110_000,
      discountCOP: 0,
      shippingCOP: 10_000,
      items: [{ id: 'a', totalCOP: 100_000 }],
      payments: [{ id: 'p1', amountCOP: 110_000, allocations: [] }],
    });
    expect(split.shippingByPayment.get('p1')).toBe(10_000);
    expect(split.lines.get('a')!.paidCOP).toBe(100_000);
    expect(split.lines.get('a')!.balanceCOP).toBe(0);
  });

  it('el descuento de la venta baja lo que vale cada línea', () => {
    const split = splitSalePayments({
      totalCOP: 90_000,
      discountCOP: 10_000,
      shippingCOP: 0,
      items: [
        { id: 'a', totalCOP: 50_000 },
        { id: 'b', totalCOP: 50_000 },
      ],
      payments: [],
    });
    expect(split.lines.get('a')!.netCOP + split.lines.get('b')!.netCOP).toBe(90_000);
  });
});

describe('validateAllocations', () => {
  const itemName = (id: string) => id;
  it('rechaza asignar más de lo que le queda a la línea', () => {
    const error = validateAllocations({
      sale: martha,
      others: [{ id: 'p0', amountCOP: 10_000, allocations: [{ saleItemId: 'kit', amountCOP: 10_000 }] }],
      amountCOP: 10_000,
      allocations: [{ saleItemId: 'kit', amountCOP: 10_000 }],
      itemName,
    });
    expect(error).toContain('kit');
  });

  it('rechaza asignar más que el abono', () => {
    expect(
      validateAllocations({
        sale: martha,
        others: [],
        amountCOP: 10_000,
        allocations: [{ saleItemId: 'kit', amountCOP: 15_000 }],
        itemName,
      }),
    ).not.toBeNull();
  });

  it('acepta una asignación parcial del abono', () => {
    expect(
      validateAllocations({
        sale: martha,
        others: [],
        amountCOP: 20_000,
        allocations: [{ saleItemId: 'kit', amountCOP: 15_000 }],
        itemName,
      }),
    ).toBeNull();
  });
});
