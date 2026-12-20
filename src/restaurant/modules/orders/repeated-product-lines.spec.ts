import { OrdersService } from './orders.service';

// El mismo producto en dos líneas (normal y "con opciones"). Se comparaba cuántos
// productos devolvía el catálogo contra cuántas LÍNEAS venían: 1 contra 2, y se
// rechazaba toda la mesa con 404 hasta que el mesero borrara una de las dos.

const ctx = {
  tenantId: 't1',
  branchId: 'b1',
  userId: 'u1',
  name: 'Mesero',
} as any;
const catalog = [
  { id: 'p-burger', name: 'Hamburguesa', priceCOP: 20000 },
  { id: 'p-jugo', name: 'Jugo', priceCOP: 8000 },
];

function build(existing: any[] = [], openOrder = true) {
  const tx = {
    order: {
      create: jest.fn(({ data }: any) =>
        Promise.resolve({ id: 'o1', ...data }),
      ),
    },
    orderItem: {
      createMany: jest.fn().mockResolvedValue({}),
      update: jest.fn().mockResolvedValue({}),
      deleteMany: jest.fn().mockResolvedValue({}),
    },
    restaurantTable: { update: jest.fn().mockResolvedValue({}) },
  };
  const prisma = {
    order: {
      findFirst: jest.fn().mockResolvedValue(
        openOrder
          ? {
              id: 'o1',
              status: 'OPEN',
              tableId: 'm1',
              createdAt: new Date(),
              items: existing,
            }
          : null,
      ),
    },
    restaurantTable: {
      findFirst: jest.fn().mockResolvedValue({ id: 'm1', status: 'AVAILABLE' }),
    },
    product: {
      findMany: jest.fn(({ where }: any) =>
        Promise.resolve(catalog.filter((p) => where.id.in.includes(p.id))),
      ),
    },
    $transaction: jest.fn((fn: any) => fn(tx)),
  };
  const events = {
    recordMany: jest.fn().mockResolvedValue({}),
    ensureOpened: jest.fn().mockResolvedValue({}),
  };
  const service = new OrdersService(
    prisma as any,
    { emit: jest.fn() } as any,
    events as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
  );
  jest.spyOn(service as any, 'mapOrder').mockImplementation((o: any) => o);
  return { service, tx };
}

const plain = { lineKey: 'p-burger-1', productId: 'p-burger', qty: 1 };
const withNote = {
  lineKey: 'p-burger-2',
  productId: 'p-burger',
  qty: 1,
  notes: 'Sin cebolla',
};

describe('mismo producto en varias líneas', () => {
  it('abre la mesa con las dos líneas', async () => {
    const { service, tx } = build([], false);
    await service.create(ctx, { tableId: 'm1', items: [plain, withNote] });
    expect(tx.order.create.mock.calls[0][0].data.items.create).toHaveLength(2);
  });

  it('agrega la segunda línea a una mesa abierta', async () => {
    const { service, tx } = build([{ ...plain, id: 'i1', sentQty: 0 }]);
    await service.addItems(ctx, 'o1', {
      items: [plain, withNote],
      replacePending: true,
    });
    const { data } = tx.orderItem.createMany.mock.calls[0][0];
    expect(data).toEqual([
      expect.objectContaining({ lineKey: 'p-burger-2', notes: 'Sin cebolla' }),
    ]);
    expect(tx.orderItem.deleteMany).not.toHaveBeenCalled();
  });

  it('un producto ya retirado del catálogo no bloquea agregar otro', async () => {
    const old = { lineKey: 'p-viejo-1', productId: 'p-viejo', qty: 1 };
    const { service, tx } = build([
      { ...old, id: 'i9', name: 'Viejo', sentQty: 1 },
    ]);
    await service.addItems(ctx, 'o1', {
      items: [old, { lineKey: 'p-jugo-1', productId: 'p-jugo', qty: 1 }],
      replacePending: true,
    });
    expect(tx.orderItem.createMany.mock.calls[0][0].data).toHaveLength(1);
  });

  it('un producto nuevo que no existe se sigue rechazando', async () => {
    const { service } = build();
    await expect(
      service.addItems(ctx, 'o1', {
        items: [{ lineKey: 'x', productId: 'no-existe', qty: 1 }],
      }),
    ).rejects.toThrow('not found');
  });
});
