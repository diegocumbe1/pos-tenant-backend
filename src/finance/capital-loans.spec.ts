import { CapitalMovement } from '@prisma/client';
import {
  loanLedger,
  repaymentGroups,
  repaymentSplitError,
} from './capital.service';

let seq = 0;
const movement = (over: Partial<CapitalMovement>): CapitalMovement => ({
  id: `m${++seq}`,
  tenantId: 't',
  branchId: 'b',
  kind: 'CONTRIBUTION',
  amountCOP: 0,
  inKind: false,
  occurredAt: new Date('2026-09-01T17:00:00Z'),
  fundingSource: null,
  fundingNote: null,
  interestRateBps: null,
  interestPeriod: null,
  purpose: null,
  source: 'MANUAL',
  note: null,
  userId: null,
  createdAt: new Date(),
  updatedAt: new Date(),
  deletedAt: null,
  repaysMovementId: null,
  paidFromBusiness: null,
  moneyAccountId: null,
  paidOutsideBusiness: null,
  closingId: null,
  counterpartyName: null,
  ...over,
});

describe('loanLedger', () => {
  it('cada abono baja SU préstamo', () => {
    const paola = movement({
      fundingSource: 'FAMILY_LOAN',
      amountCOP: 939_000,
    });
    const alexandra = movement({
      fundingSource: 'PARTNER',
      amountCOP: 1_451_000,
    });
    const abono = movement({
      kind: 'LOAN_REPAYMENT',
      amountCOP: 300_000,
      repaysMovementId: paola.id,
      paidFromBusiness: true,
    });
    const ledger = loanLedger([paola, alexandra, abono]);
    expect(ledger.outstandingOf(paola)).toBe(639_000);
    expect(ledger.outstandingOf(alexandra)).toBe(1_451_000);
    expect(ledger.personalOutstandingCOP).toBe(2_090_000);
    expect(ledger.repaidFromBusinessCOP).toBe(300_000);
    // Lo prestado a nombre del dueño es deuda, no plata propia.
    expect(ledger.personalPrincipalCOP).toBe(2_390_000);
  });

  it('los ahorros no son deuda', () => {
    const ahorro = movement({ fundingSource: 'SAVINGS', amountCOP: 178_000 });
    expect(loanLedger([ahorro]).personalOutstandingCOP).toBe(0);
  });

  it('pagado del bolsillo baja la deuda pero no cuenta como plata del negocio', () => {
    const loan = movement({ kind: 'LOAN_IN', amountCOP: 1_000_000 });
    const abono = movement({
      kind: 'LOAN_REPAYMENT',
      amountCOP: 1_000_000,
      repaysMovementId: loan.id,
      paidFromBusiness: false,
    });
    const ledger = loanLedger([loan, abono]);
    expect(ledger.businessOutstandingCOP).toBe(0);
    expect(ledger.repaidFromBusinessCOP).toBe(0);
  });

  it('los abonos viejos sin préstamo asignado se aplican a los préstamos del negocio', () => {
    const loan = movement({ kind: 'LOAN_IN', amountCOP: 1_776_000 });
    const legacy = movement({ kind: 'LOAN_REPAYMENT', amountCOP: 500_000 });
    const ledger = loanLedger([loan, legacy]);
    expect(ledger.outstandingOf(loan)).toBe(1_276_000);
    expect(ledger.repaidFromBusinessCOP).toBe(500_000);
  });
});

describe('repaymentSplitError', () => {
  const setup = () => {
    const sept13 = movement({
      fundingSource: 'FAMILY_LOAN',
      amountCOP: 474_000,
    });
    const sept21 = movement({
      fundingSource: 'FAMILY_LOAN',
      amountCOP: 465_000,
    });
    const abono = movement({
      kind: 'LOAN_REPAYMENT',
      amountCOP: 400_000,
      repaysMovementId: sept13.id,
    });
    return { sept13, sept21, capital: [sept13, sept21, abono] };
  };

  it('acepta un pago repartido hasta lo que falta de cada préstamo', () => {
    const { sept13, sept21, capital } = setup();
    const splits = [
      { movementId: sept13.id, amountCOP: 74_000 },
      { movementId: sept21.id, amountCOP: 191_000 },
    ];
    expect(repaymentSplitError(capital, splits)).toBeNull();
  });

  it('rechaza abonar más de lo que falta, contando los abonos anteriores', () => {
    const { sept13, capital } = setup();
    expect(
      repaymentSplitError(capital, [
        { movementId: sept13.id, amountCOP: 74_001 },
      ]),
    ).toContain('le faltan 74000');
  });

  it('rechaza el mismo préstamo dos veces: juntos podrían pasarse', () => {
    const { sept13, capital } = setup();
    const half = { movementId: sept13.id, amountCOP: 50_000 };
    expect(repaymentSplitError(capital, [half, half])).toContain('dos veces');
  });

  it('rechaza lo que no es préstamo o no es de esta sede', () => {
    const ahorro = movement({ fundingSource: 'SAVINGS', amountCOP: 100_000 });
    for (const movementId of [ahorro.id, 'ajeno']) {
      expect(
        repaymentSplitError([ahorro], [{ movementId, amountCOP: 1 }]),
      ).toContain('no es un préstamo');
    }
  });
});

describe('repaymentGroups', () => {
  const at = (ms: number) => new Date(Date.parse('2026-12-29T17:00:00Z') + ms);
  const abono = (amountCOP: number, ms: number, userId = 'u1') =>
    movement({
      kind: 'LOAN_REPAYMENT',
      amountCOP,
      userId,
      createdAt: at(ms),
    });

  it('junta las partes de un pago aunque difieran en milisegundos', () => {
    const parts = [abono(74_000, 0), abono(184_000, 120), abono(7_000, 260)];
    const groups = repaymentGroups([...parts].reverse());
    const group = groups.get(parts[2].id);
    expect(group?.totalCOP).toBe(265_000);
    expect(group?.movementIds).toEqual(parts.map((p) => p.id));
  });

  it('no junta pagos distintos ni de otra persona', () => {
    const groups = repaymentGroups([
      abono(120_000, 0),
      abono(281_000, 40_000),
      abono(50_000, 100, 'u2'),
      movement({ kind: 'OWNER_WITHDRAWAL', userId: 'u1', createdAt: at(0) }),
    ]);
    expect(groups.size).toBe(0);
  });
});
