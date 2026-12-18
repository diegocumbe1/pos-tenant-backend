import { SupportCasesService } from './support-cases.service';

const actor = { id: 'admin-1', name: 'Diego' };

/** Los datos que recibió el primer llamado de un mock de Prisma. */
function dataOf(mock: jest.Mock): Record<string, unknown> {
  const calls = mock.mock.calls as Array<[{ data: Record<string, unknown> }]>;
  return calls[0][0].data;
}

function build(current: Record<string, unknown>) {
  const tx = {
    supportCase: {
      update: jest.fn().mockResolvedValue({}),
      findUniqueOrThrow: jest.fn().mockResolvedValue({ id: 'c1', notes: [] }),
    },
    supportCaseNote: { create: jest.fn().mockResolvedValue({}) },
  };
  const prisma = {
    supportCase: { findUnique: jest.fn().mockResolvedValue(current) },
    $transaction: jest.fn((fn: (t: typeof tx) => unknown) => fn(tx)),
  };
  return { service: new SupportCasesService(prisma as never), tx };
}

describe('SupportCasesService.update', () => {
  it('al resolver pone la fecha y deja la nota del cambio de estado', async () => {
    const { service, tx } = build({
      id: 'c1',
      status: 'IN_PROGRESS',
      resolvedAt: null,
    });

    await service.update('c1', { status: 'RESOLVED' }, actor);

    const data = dataOf(tx.supportCase.update);
    expect(data.resolvedAt).toBeInstanceOf(Date);
    expect(dataOf(tx.supportCaseNote.create).body).toBe(
      'Estado: En proceso → Resuelto',
    );
  });

  it('al reabrir borra la fecha de resolución', async () => {
    const { service, tx } = build({
      id: 'c1',
      status: 'RESOLVED',
      resolvedAt: new Date('2026-12-18T16:38:00Z'),
    });

    await service.update('c1', { status: 'OPEN' }, actor);

    expect(dataOf(tx.supportCase.update).resolvedAt).toBeNull();
  });

  it('editar textos sin cambiar estado no deja nota; vacío borra el campo', async () => {
    const { service, tx } = build({
      id: 'c1',
      status: 'OPEN',
      resolvedAt: null,
    });

    await service.update(
      'c1',
      { diagnosis: '  Solo descontaba al enviar a cocina ', summary: '  ' },
      actor,
    );

    const data = dataOf(tx.supportCase.update);
    expect(data.diagnosis).toBe('Solo descontaba al enviar a cocina');
    expect(data.summary).toBeNull();
    expect(data.resolution).toBeUndefined();
    expect(data.resolvedAt).toBeUndefined();
    expect(tx.supportCaseNote.create).not.toHaveBeenCalled();
  });
});
