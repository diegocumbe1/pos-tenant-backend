import { PrintJobsService } from './print-jobs.service';

const ctx = { tenantId: 't1', branchId: 'b1', userId: 'u1' } as any;

function build(status: string | null) {
  const updateMany = jest.fn().mockResolvedValue({ count: 1 });
  const prisma = {
    order: { findFirst: jest.fn().mockResolvedValue(status && { status }) },
    printJob: { updateMany },
  };
  return { service: new PrintJobsService(prisma as any), updateMany };
}

describe('PrintJobsService.cancelByOrder', () => {
  it('al cobrar limpia las comandas pero deja en cola el recibo', async () => {
    const { service, updateMany } = build('CLOSED');
    await service.cancelByOrder(ctx, 'o1', 'Orden cerrada');
    expect(updateMany.mock.calls[0][0].where.documentType).toEqual({
      not: 'RECEIPT',
    });
  });

  it('al anular cancela todo, también el recibo', async () => {
    const { service, updateMany } = build('VOIDED');
    await service.cancelByOrder(ctx, 'o1', 'Orden anulada');
    expect(updateMany.mock.calls[0][0].where.documentType).toBeUndefined();
  });
});
