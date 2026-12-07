import { dayStartCO } from '../common/date.util';
import {
  addMonthsDay,
  hasChargeNear,
  isProofMime,
  ProofSubscription,
  quickConfirmBlockers,
  suggestedPeriod,
} from './payment-proof-rules';

const sub = (over: Partial<ProofSubscription> = {}): ProofSubscription => ({
  status: 'ACTIVE',
  billingCycle: 'monthly',
  trialEndsAt: null,
  nextPaymentDueAt: dayStartCO('2026-12-10'),
  currentPeriodEnd: dayStartCO('2026-12-10'),
  graceEndsAt: null,
  ...over,
});

describe('isProofMime', () => {
  it('acepta fotos y PDF', () => {
    expect(isProofMime('image/jpeg')).toBe(true);
    expect(isProofMime('application/pdf')).toBe(true);
    expect(isProofMime('audio/ogg; codecs=opus')).toBe(false);
    expect(isProofMime(null)).toBe(false);
  });
});

describe('hasChargeNear', () => {
  it('solo desde 7 días antes del vencimiento', () => {
    expect(hasChargeNear('2026-12-02', sub())).toBe(false);
    expect(hasChargeNear('2026-12-03', sub())).toBe(true);
    expect(hasChargeNear('2026-12-20', sub())).toBe(true);
  });

  it('vencida o suspendida siempre; cancelada nunca', () => {
    expect(hasChargeNear('2026-11-01', sub({ status: 'PAST_DUE' }))).toBe(true);
    expect(hasChargeNear('2026-11-01', sub({ status: 'SUSPENDED' }))).toBe(true);
    expect(hasChargeNear('2026-12-10', sub({ status: 'CANCELED' }))).toBe(false);
  });
});

describe('addMonthsDay', () => {
  it('respeta el fin de mes', () => {
    expect(addMonthsDay('2026-12-10', 1)).toBe('2027-01-10');
    expect(addMonthsDay('2027-01-31', 1)).toBe('2027-02-28');
  });
});

describe('suggestedPeriod', () => {
  it('quien paga antes sigue desde el vencimiento', () => {
    expect(suggestedPeriod('2026-12-08', sub())).toEqual({
      periodStart: '2026-12-10',
      periodEnd: '2027-01-10',
    });
  });

  it('dentro de la gracia también sigue desde el vencimiento', () => {
    expect(suggestedPeriod('2026-12-15', sub()).periodStart).toBe('2026-12-10');
  });

  it('pasada la gracia o suspendida arranca hoy', () => {
    expect(suggestedPeriod('2026-12-16', sub()).periodStart).toBe('2026-12-16');
    expect(
      suggestedPeriod('2026-12-12', sub({ status: 'SUSPENDED' })).periodStart,
    ).toBe('2026-12-12');
  });
});

describe('quickConfirmBlockers', () => {
  it('combo, cuotas y ciclos no mensuales van por la ficha', () => {
    expect(
      quickConfirmBlockers({ billingCycle: 'monthly', inCombo: false, openInstallmentPlan: false }),
    ).toEqual([]);
    expect(
      quickConfirmBlockers({ billingCycle: 'yearly', inCombo: true, openInstallmentPlan: true }),
    ).toHaveLength(3);
  });
});
