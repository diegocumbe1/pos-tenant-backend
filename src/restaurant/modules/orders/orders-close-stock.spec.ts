import { OrdersService } from './orders.service';

// Lo que se cobra sin haber pasado por cocina tiene que salir del inventario.
// Caso real (Ruta 43, dic-2026): una cerveza que se suma después del envío, o
// una venta de mostrador que se cobra directo, quedaba con sentQty < qty y el
// stock nunca bajaba.

const ctx = {
  tenantId: 't1',
  branchId: 'b1',
  userId: 'u1',
  name: 'Caja',
} as any;

const carne = {
  id: 'ing-carne',
  name: 'Carne molida',
  purchaseUnit: 'g',
  recipeUnit: 'g',
  purchaseToRecipeFactor: null,
  technicalWastePercentage: 0,
  currentStock: 1000,
  grossUnitCost: 30,
  netUnitCost: 30,
};
const cerveza = {
  id: 'ing-cerveza',
  name: 'Cerveza',
  purchaseUnit: 'unit',
  recipeUnit: 'unit',
  purchaseToRecipeFactor: null,
  technicalWastePercentage: 0,
  currentStock: 0, // el conteo del sistema ya estaba desfasado
  grossUnitCost: 2500,
  netUnitCost: 2500,
};

function build(items: any[]) {
  const recipeLines = [
    {
      productId: 'p-burger',
      ingredientId: carne.id,
      quantity: 130,
      unit: 'g',
      wastePercent: 0,
      ingredient: carne,
    },
    {
      productId: 'p-cerveza',
      ingredientId: cerveza.id,
      quantity: 1,
      unit: 'unit',
      wastePercent: 0,
      ingredient: cerveza,
    },
  ];
  const tx = {
    orderItem: {
      findMany: jest.fn().mockResolvedValue(items),
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({}),
    },
    recipeLine: {
      findMany: jest.fn(({ where }: any) =>
        Promise.resolve(
          recipeLines.filter((l) => where.productId.in.includes(l.productId)),
        ),
      ),
    },
    stockMovement: { createMany: jest.fn().mockResolvedValue({}) },
    ingredient: { update: jest.fn().mockResolvedValue({}) },
    order: { update: jest.fn().mockResolvedValue({}) },
    restaurantTable: { update: jest.fn().mockResolvedValue({}) },
  };
  const total = items.reduce((s, i) => s + i.priceCOP * i.qty, 0);
  const prisma = {
    order: {
      findFirst: jest.fn().mockResolvedValue({
        id: 'o1',
        status: 'OPEN',
        tableId: 'tbl1',
        terminalId: null,
        items,
      }),
      findUnique: jest.fn().mockResolvedValue(null),
    },
    paymentSplit: {
      findMany: jest
        .fn()
        .mockResolvedValue([{ id: 's1', totalCOP: total, contributions: [] }]),
    },
    $transaction: jest.fn((fn: any) => fn(tx)),
  };
  const service = new OrdersService(
    prisma as any,
    { emit: jest.fn() } as any,
    { record: jest.fn().mockResolvedValue({}) } as any,
    { enqueue: jest.fn() } as any,
    {} as any,
    { createForOrder: jest.fn() } as any,
    { dispatch: jest.fn().mockResolvedValue({}) } as any,
  );
  jest.spyOn(service as any, 'recordCashSale').mockResolvedValue(null as never);
  return { service, tx };
}

const item = (over: any) => ({
  lineKey: over.id,
  notes: null,
  additions: null,
  modifiers: null,
  unitCostCOP: null,
  ...over,
});

describe('OrdersService.close — inventario de lo no enviado a cocina', () => {
  it('descuenta lo que se cobró sin pasar por cocina y no lo bloquea sin stock', async () => {
    const items = [
      // Ya se envió una hamburguesa; después se subió a 2 y se cobró.
      item({
        id: 'i1',
        productId: 'p-burger',
        name: 'Original Burger',
        priceCOP: 20000,
        qty: 2,
        sentQty: 1,
        unitCostCOP: 3900,
      }),
      // Cerveza agregada al final, nunca enviada. El sistema dice 0 en stock.
      item({
        id: 'i2',
        productId: 'p-cerveza',
        name: 'Cerveza',
        priceCOP: 6000,
        qty: 2,
        sentQty: 0,
      }),
    ];
    const { service, tx } = build(items);

    await service.close(ctx, 'o1', {} as any);

    const movements = tx.stockMovement.createMany.mock.calls[0][0].data;
    expect(
      movements.map((m: any) => [m.ingredientId, m.quantity, m.newStock]),
    ).toEqual([
      [carne.id, -130, 870], // solo la unidad pendiente
      [cerveza.id, -2, -2], // se cobra igual; el negativo avisa del desfase
    ]);
    expect(tx.orderItem.update).toHaveBeenCalledWith({
      where: { id: 'i2' },
      data: { sentQty: 2 },
    });
    // El costo de la orden incluye la cerveza costeada al cobrar.
    const orderData = tx.order.update.mock.calls[0][0].data;
    expect(orderData.costCOP).toBe(3900 * 2 + 2500 * 2);
  });

  it('no vuelve a descontar lo que ya pasó por cocina', async () => {
    const { service, tx } = build([
      item({
        id: 'i1',
        productId: 'p-burger',
        name: 'Original Burger',
        priceCOP: 20000,
        qty: 3,
        sentQty: 3,
        unitCostCOP: 3900,
      }),
    ]);

    await service.close(ctx, 'o1', {} as any);

    expect(tx.stockMovement.createMany).not.toHaveBeenCalled();
    expect(tx.ingredient.update).not.toHaveBeenCalled();
    expect(tx.order.update.mock.calls[0][0].data.costCOP).toBe(3900 * 3);
  });
});

// Un combo no tiene receta propia: descuenta la de sus componentes × cantidad,
// según la foto guardada en la línea (docs/PLAN_COMBOS_Y_PROMOCIONES_RESTAURANTE.md).
describe('OrdersService.close — combos', () => {
  it('descuenta el inventario y el costo de los componentes del combo', async () => {
    const { service, tx } = build([
      item({
        id: 'i1',
        productId: 'p-combo',
        name: 'Combo Pareja',
        priceCOP: 52000,
        qty: 2,
        sentQty: 0,
        // Por UNA unidad de combo: 2 hamburguesas y 2 cervezas.
        comboComponents: [
          { productId: 'p-burger', name: 'Original Burger', qty: 2 },
          { productId: 'p-cerveza', name: 'Cerveza', qty: 2 },
        ],
      }),
    ]);

    await service.close(ctx, 'o1', {} as any);

    // Pidió las recetas de los componentes, no la del combo.
    const asked = tx.recipeLine.findMany.mock.calls[0][0].where.productId.in;
    expect(asked.sort()).toEqual(['p-burger', 'p-cerveza']);

    const movements = tx.stockMovement.createMany.mock.calls[0][0].data;
    expect(
      movements.map((m: any) => [m.ingredientId, m.quantity, m.newStock]),
    ).toEqual([
      [carne.id, -520, 480], // 130 g × 2 hamburguesas × 2 combos
      [cerveza.id, -4, -4], // 1 × 2 cervezas × 2 combos
    ]);
    // Costo de UNA unidad de combo = 2 × 3900 + 2 × 2500, congelado en la línea.
    expect(tx.orderItem.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['i1'] } },
      data: { unitCostCOP: 2 * 3900 + 2 * 2500 },
    });
    expect(tx.order.update.mock.calls[0][0].data.costCOP).toBe(
      2 * (2 * 3900 + 2 * 2500),
    );
  });
});
