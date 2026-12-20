import { withCurrentNames } from './current-names';
import { paymentNoteOf } from './payment-notes';
import { SalesService } from './sales.service';
import { buildWaiterRanking } from './waiter-ranking';

describe('withCurrentNames', () => {
  const ev = (actorId: string, actorName: string) => ({
    type: 'ITEM_ADDED', actorId, actorName, actorRole: 'WAITER',
    metadata: { deltaQty: 1 },
  });

  it('el ranking sale con el nombre actual y en una sola fila', () => {
    const events = withCurrentNames(
      [ev('u1', 'kelly'), ev('u1', 'Diego'), ev('borrado', 'Ana')],
      new Map([['u1', 'Diego']]),
    );
    const { rows } = buildWaiterRanking([{ id: 'o1', totalCOP: 1000, events }]);
    expect(rows.map((r) => [r.name, r.takenUnits])).toEqual([
      ['Diego', 2],
      ['Ana', 1],
    ]);
  });
});

describe('paymentNoteOf', () => {
  it.each([
    [{ metadata: { paymentNote: ' Vuelto por Nequi ' } }, 'Vuelto por Nequi'],
    [{ note: 'Servicio (no se cobró): Don Carlos' }, 'Don Carlos'],
    [{ note: 'Servicio (no se cobró)' }, null],
    [{ note: null, metadata: { totalCOP: 1 } }, null],
  ])('%j', (event, expected) => expect(paymentNoteOf(event)).toBe(expected));
});

describe('SalesService.paymentNotes', () => {
  it('busca en la sede, desde el cierre anterior y hasta este', async () => {
    const findMany = jest.fn().mockResolvedValue([
      {
        id: 'e1', at: new Date('2026-12-20T01:00:00Z'), actorId: 'u1',
        actorName: 'kelly', note: 'Vuelto por Nequi',
        metadata: {
          paymentNote: 'Vuelto por Nequi', totalCOP: 50000,
          contributions: [{ method: 'cash', amount: 50000 }],
        },
        order: { id: 'o1', table: { code: 'M4' } },
      },
      { id: 'e2', at: new Date(), note: 'Servicio (no se cobró)', metadata: {}, order: { id: 'o2', table: null } },
    ]);
    const prisma = {
      orderEvent: { findMany },
      user: { findMany: jest.fn().mockResolvedValue([{ id: 'u1', name: 'Diego' }]) },
    };
    const service = new SalesService(prisma as never, {} as never);
    const ctx = { tenantId: 't1', branchId: 'b1' } as never;
    const { notes } = await service.paymentNotes(ctx, '2026-12-19T05:00:00.000Z', '2026-12-20');

    expect(notes).toEqual([
      {
        id: 'e1', orderId: 'o1', tableCode: 'M4', at: '2026-12-20T01:00:00.000Z',
        note: 'Vuelto por Nequi', totalCOP: 50000, methods: ['cash'], by: 'Diego',
      },
    ]);
    const { where } = findMany.mock.calls[0][0];
    expect(where.order).toMatchObject({ branchId: 'b1' });
    expect(where.at).toEqual({
      gt: new Date('2026-12-19T05:00:00.000Z'),
      lte: new Date('2026-12-21T04:59:59.999Z'),
    });
  });
});
