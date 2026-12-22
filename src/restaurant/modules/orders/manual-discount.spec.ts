import { OrdersService } from './orders.service';

// Descuento manual en caja (F2B): plan + interruptor + permiso, total neto en
// múltiplos de $50, aviso si la cuenta ya traía promociones, y la traza.

const owner = {
  tenantId: 't1',
  branchId: 'b1',
  userId: 'u1',
  roleCode: 'OWNER',
  isRoot: false,
  permissions: new Set<string>(),
};
const cashier = { ...owner, userId: 'u2', roleCode: 'CASHIER' };

type Item = {
  productId: string;
  name: string;
  qty: number;
  priceCOP: number;
  listPriceCOP: number | null;
  promotionName: string | null;
  comboComponents: unknown;
  unitCostCOP: null;
};

const burger: Item = {
  productId: 'p1',
  name: 'Burger',
  qty: 1,
  priceCOP: 25000,
  listPriceCOP: null,
  promotionName: null,
  comboComponents: null,
  unitCostCOP: null,
};

function build(options: { items?: Item[]; available?: boolean } = {}) {
  const items = options.items ?? [burger];
  const tx = {
    paymentSplit: { create: jest.fn().mockResolvedValue({}) },
    restaurantTable: { update: jest.fn().mockResolvedValue({}) },
  };
  const prisma = {
    order: {
      findFirst: jest.fn().mockResolvedValue({
        id: 'o1',
        status: 'OPEN',
        tableId: 'tbl1',
        items,
      }),
    },
    paymentSplit: {
      aggregate: jest
        .fn()
        .mockResolvedValue({ _sum: { totalCOP: null, discountCOP: null } }),
    },
    $transaction: jest.fn((fn: (t: typeof tx) => unknown) => fn(tx)),
  };
  const events = { record: jest.fn().mockResolvedValue({}) };
  const settings = {
    discountAvailable: jest.fn().mockResolvedValue(options.available ?? true),
  };
  const service = new OrdersService(
    prisma as never,
    { emit: jest.fn() } as never,
    events as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    undefined,
    settings as never,
  );
  jest.spyOn(service, 'findOne').mockResolvedValue({} as never);
  return { service, tx, events };
}

function dto(amountCOP: number, extra: Record<string, unknown> = {}) {
  const subtotal = 25000;
  return {
    contributions: [{ method: 'cash', amount: subtotal - amountCOP }],
    items: [{ productId: 'p1', name: 'Burger', qty: 1, priceCOP: subtotal }],
    totalCOP: subtotal - amountCOP,
    discount: { amountCOP, pct: 10, reason: 'frequent', ...extra },
  } as never;
}

describe('descuento manual en caja', () => {
  it('el dueño lo aplica: el pago guarda el descuento y queda la traza', async () => {
    const { service, tx, events } = build();
    await service.requestPayment(owner as never, 'o1', dto(2500));
    expect(tx.paymentSplit.create.mock.calls[0][0].data).toMatchObject({
      totalCOP: 22500,
      discountCOP: 2500,
      discountPct: 10,
      discountReason: 'Cliente frecuente',
      discountedByUserId: 'u1',
    });
    const event = events.record.mock.calls.find(
      (c: [{ type: string }]) => c[0].type === 'DISCOUNT_APPLIED',
    )![0];
    expect(event.note).toBe('Descuento de $2.500 (10 %) · Cliente frecuente');
    expect(event.metadata).toMatchObject({
      subtotalCOP: 25000,
      totalCOP: 22500,
    });
  });

  it('sin el permiso no lo puede aplicar un cajero; con el permiso sí', async () => {
    const { service, tx } = build();
    await expect(
      service.requestPayment(cashier as never, 'o1', dto(2500)),
    ).rejects.toThrow('Solo el dueño o quien tenga permiso');
    const allowed = {
      ...cashier,
      permissions: new Set(['restaurant:orders:discount']),
    };
    await service.requestPayment(allowed as never, 'o1', dto(2500));
    expect(tx.paymentSplit.create).toHaveBeenCalledTimes(1);
  });

  it('no aplica si el plan o el interruptor no lo permiten', async () => {
    const { service } = build({ available: false });
    await expect(
      service.requestPayment(owner as never, 'o1', dto(2500)),
    ).rejects.toThrow('no está activo');
  });

  it('el total neto queda en múltiplos de $50', async () => {
    const { service } = build();
    await expect(
      service.requestPayment(owner as never, 'o1', dto(2520)),
    ).rejects.toThrow('múltiplos de $50');
  });

  it('con "otro" exige escribir el motivo', async () => {
    const { service } = build();
    await expect(
      service.requestPayment(
        owner as never,
        'o1',
        dto(2500, { reason: 'other' }),
      ),
    ).rejects.toThrow('Escribe el motivo');
  });

  it('si la cuenta ya tiene promoción pide confirmar, y al confirmar lo deja en la traza', async () => {
    const promo: Item = {
      ...burger,
      listPriceCOP: 27500,
      promotionName: 'Navidad',
    };
    const { service, events } = build({ items: [promo] });
    await expect(
      service.requestPayment(owner as never, 'o1', dto(2500)),
    ).rejects.toMatchObject({ response: { code: 'ORDER_HAS_DISCOUNTS' } });

    await service.requestPayment(
      owner as never,
      'o1',
      dto(2500, { confirmedPriorDiscounts: true }),
    );
    const event = events.record.mock.calls.find(
      (c: [{ type: string }]) => c[0].type === 'DISCOUNT_APPLIED',
    )![0];
    expect(event.note).toContain('ya tenía Navidad −$2.500');
    expect(event.metadata.confirmedPriorDiscounts).toBe(true);
  });
});
