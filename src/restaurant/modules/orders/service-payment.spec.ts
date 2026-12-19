import { OrdersService } from './orders.service';
import { isServiceSplit, serviceTotalCOP } from './service-payment';

const owner = { tenantId: 't1', branchId: 'b1', userId: 'u1', roleCode: 'OWNER' };

function build() {
  const tx = {
    paymentSplit: { create: jest.fn().mockResolvedValue({}) },
    restaurantTable: { update: jest.fn().mockResolvedValue({}) },
  };
  const prisma = {
    order: {
      findFirst: jest.fn().mockResolvedValue({
        id: 'o1', status: 'OPEN', tableId: 'tbl1', items: [],
      }),
    },
    $transaction: jest.fn((fn: any) => fn(tx)),
  };
  const events = { record: jest.fn().mockResolvedValue({}) };
  const service = new OrdersService(
    prisma as any, { emit: jest.fn() } as any, events as any,
    {} as any, {} as any, {} as any, {} as any,
  );
  jest.spyOn(service, 'findOne').mockResolvedValue({} as never);
  return { service, tx, events };
}

const dto = (contributions: any[]) =>
  ({
    contributions,
    items: [{ productId: 'p1', name: 'Burger', qty: 1, priceCOP: 20000 }],
    totalCOP: 20000,
    serviceNote: 'Don Carlos',
  }) as any;
const full = [{ method: 'service', amount: 20000 }];

describe('pago marcado como servicio', () => {
  it('el dueño lo registra y queda para quién fue', async () => {
    const { service, tx, events } = build();
    await service.requestPayment(owner as any, 'o1', dto(full));
    expect(tx.paymentSplit.create).toHaveBeenCalled();
    expect(events.record.mock.calls[1][0].note).toBe(
      'Servicio (no se cobró): Don Carlos',
    );
  });

  it.each(['WAITER', 'CASHIER', 'MANAGER', 'ADMIN'])(
    '%s no puede marcarlo',
    async (roleCode) => {
      const { service, tx } = build();
      await expect(
        service.requestPayment({ ...owner, roleCode } as any, 'o1', dto(full)),
      ).rejects.toThrow('Solo el dueño');
      expect(tx.paymentSplit.create).not.toHaveBeenCalled();
    },
  );

  it('un mesero sigue cobrando normal', async () => {
    const { service, tx } = build();
    await service.requestPayment(
      { ...owner, roleCode: 'WAITER' } as any,
      'o1',
      dto([{ method: 'cash', amount: 20000 }]),
    );
    expect(tx.paymentSplit.create).toHaveBeenCalled();
  });

  it('no se mezcla con plata en el mismo pago', async () => {
    const { service } = build();
    await expect(
      service.requestPayment(
        owner as any,
        'o1',
        dto([
          { method: 'service', amount: 10000 },
          { method: 'cash', amount: 10000 },
        ]),
      ),
    ).rejects.toThrow('no se mezcla');
  });

  it('separa lo servido de lo cobrado', () => {
    const splits = [
      { totalCOP: 20000, contributions: [{ method: 'service' }] },
      { totalCOP: 5000, contributions: [{ method: 'cash' }] },
    ];
    expect(splits.map(isServiceSplit)).toEqual([true, false]);
    expect(serviceTotalCOP(splits)).toBe(20000);
  });
});
