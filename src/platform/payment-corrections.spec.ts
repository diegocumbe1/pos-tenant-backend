import { calendarDayCO, dayEndCO, dayStartCO } from '../common/date.util';
import {
  PaymentCorrectionsService,
  subscriptionPeriodFor,
} from './payment-corrections';

const pay = (from: string, to: string, extra = {}) => ({
  periodStart: dayStartCO(from),
  periodEnd: dayEndCO(to),
  extendsPeriod: true,
  balanceAfter: null,
  nextDueAt: null,
  ...extra,
});
const sub = {
  currentPeriodStart: dayStartCO('2027-01-16'),
  currentPeriodEnd: dayEndCO('2027-02-16'),
  createdAt: dayStartCO('2026-12-01'),
};

describe('subscriptionPeriodFor', () => {
  it('devuelve la vigencia al pago que queda', () => {
    const r = subscriptionPeriodFor('2027-01-16', sub, [
      pay('2026-12-16', '2027-01-16'),
    ]);
    expect(calendarDayCO(r.currentPeriodStart)).toBe('2026-12-16');
    expect(calendarDayCO(r.currentPeriodEnd!)).toBe('2027-01-16');
    expect(calendarDayCO(r.nextPaymentDueAt!)).toBe('2027-01-16');
    expect(calendarDayCO(r.graceEndsAt!)).toBe('2027-01-21');
  });

  it('sin cambio de vencimiento no pisa el próximo pago', () => {
    const r = subscriptionPeriodFor('2027-02-16', sub, []);
    expect(Object.keys(r)).toEqual(['currentPeriodStart']);
  });

  it('sin pago detrás, el inicio nunca queda después del fin', () => {
    const r = subscriptionPeriodFor('2027-01-15', sub, []);
    expect(r.currentPeriodStart).toEqual(sub.createdAt);
  });

  it('respeta la cuota pendiente del pago que queda', () => {
    const r = subscriptionPeriodFor('2027-06-16', sub, [
      pay('2026-12-16', '2027-06-16', {
        balanceAfter: 50000,
        nextDueAt: dayEndCO('2027-03-16'),
      }),
    ]);
    expect(calendarDayCO(r.nextPaymentDueAt!)).toBe('2027-03-16');
    expect(calendarDayCO(r.graceEndsAt!)).toBe('2027-03-21');
  });
});

describe('PaymentCorrectionsService', () => {
  function setup(charge: object | null, payment = {}) {
    const row = {
      id: 'p1',
      tenantId: 't1',
      kind: 'payment',
      amount: 27800,
      officialPrice: 69500,
      netCOP: null,
      installmentGroupId: null,
      installmentNo: null,
      ...pay('2027-01-16', '2027-02-16'),
      ...payment,
    };
    const tx = {
      subscriptionPayment: {
        findFirst: jest.fn().mockResolvedValue(row),
        findMany: jest
          .fn()
          .mockResolvedValue([pay('2026-12-16', '2027-01-16')]),
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn(({ data }) => Promise.resolve({ ...row, ...data })),
        count: jest.fn().mockResolvedValue(1),
      },
      subscriptionCharge: {
        findFirst: jest.fn().mockResolvedValue(charge),
        update: jest.fn(),
      },
      promoRedemption: { deleteMany: jest.fn() },
      subscription: {
        findUnique: jest.fn().mockResolvedValue(sub),
        update: jest.fn(({ data }) => Promise.resolve({ ...sub, ...data })),
      },
      expense: { count: jest.fn().mockResolvedValue(0) },
      platformAuditLog: { create: jest.fn() },
    };
    const prisma = { $transaction: (fn: (t: unknown) => unknown) => fn(tx) };
    return { tx, service: new PaymentCorrectionsService(prisma as never) };
  }
  const dto = { reason: 'Duplicado', currentPeriodEnd: '2027-01-16' };

  it('anula, devuelve la vigencia y guarda el pago completo en auditoría', async () => {
    const { tx, service } = setup(null);
    await service.void('t1', 'p1', dto, 'admin');
    expect(tx.subscriptionPayment.deleteMany).toHaveBeenCalledWith({
      where: { id: 'p1', tenantId: 't1' },
    });
    const { data } = tx.subscription.update.mock.calls[0][0];
    expect(calendarDayCO(data.currentPeriodEnd)).toBe('2027-01-16');
    const log = tx.platformAuditLog.create.mock.calls[0][0].data;
    expect(log.before).toMatchObject({ id: 'p1', amount: 27800 });
    expect(log.after).toMatchObject({ voidReason: 'Duplicado' });
  });

  it('cancela la cuenta de cobro y libera el código', async () => {
    const { tx, service } = setup({ id: 'c1', reference: 'R' });
    await service.void('t1', 'p1', dto, 'admin');
    expect(tx.subscriptionCharge.update.mock.calls[0][0].data).toMatchObject({
      status: 'canceled',
      paymentId: null,
    });
    expect(tx.promoRedemption.deleteMany).toHaveBeenCalledWith({
      where: { chargeId: 'c1' },
    });
  });

  it.each([
    ['pasarela', { id: 'c1', providerTxId: 'tx' }, {}],
    ['combo', { id: 'c1', groupChargeId: 'g' }, {}],
    [
      'cuota con posteriores',
      null,
      { installmentGroupId: 'g', installmentNo: 1 },
    ],
  ])('no anula: %s', async (_name, charge, payment) => {
    const { tx, service } = setup(charge, payment);
    await expect(service.void('t1', 'p1', dto, 'admin')).rejects.toThrow();
    expect(tx.subscriptionPayment.deleteMany).not.toHaveBeenCalled();
  });

  it('corregir mueve también el periodo de la cuenta de cobro', async () => {
    const { tx, service } = setup({ id: 'c1' });
    await service.correct(
      't1',
      'p1',
      { ...dto, periodStart: '2026-12-16', periodEnd: '2027-01-16' },
      'admin',
    );
    const { data } = tx.subscriptionCharge.update.mock.calls[0][0];
    expect(calendarDayCO(data.periodEnd)).toBe('2027-01-16');
  });

  it('el monto de una cuenta de cobro no se edita', async () => {
    const { service } = setup({ id: 'c1' });
    await expect(
      service.correct('t1', 'p1', { reason: 'Error', amount: 1 }, 'admin'),
    ).rejects.toThrow('cuenta de cobro');
  });

  it('corregir el monto recalcula el descuento', async () => {
    const { tx, service } = setup(null);
    await service.correct('t1', 'p1', { reason: 'Error', amount: 30000 }, 'a');
    expect(tx.subscriptionPayment.update.mock.calls[0][0].data).toMatchObject({
      amount: 30000,
      discountApplied: 39500,
    });
  });
});
