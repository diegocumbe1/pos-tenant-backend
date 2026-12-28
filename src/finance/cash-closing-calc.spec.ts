import {
  accountsByDay,
  collectedByMethod,
  closingHints,
  balanceFromSalesIn,
  computeChain,
  currentBalances,
  dailyBreakdown,
  differenceRows,
  monthlyHistory,
  pendingDifference,
  rowAccount,
  splitBase,
  type ClosingInput,
} from './cash-closing-calc';
import type { CashMovement } from './finance.service';
import { dayEndCO } from '../common/date.util';

const at = (day: string) => new Date(`${day}T12:00:00-05:00`);
const sale = (
  day: string,
  amountCOP: number,
  method = 'CASH',
): CashMovement => ({
  at: at(day),
  direction: 'IN',
  category: 'SALES',
  origin: 'SALES',
  amountCOP,
  method,
});
const expense = (
  day: string,
  amountCOP: number,
  extra: Partial<CashMovement> = {},
): CashMovement => ({
  at: at(day),
  direction: 'OUT',
  category: 'OTHER',
  origin: 'EXPENSE',
  amountCOP,
  label: 'Gasto',
  ...extra,
});

const accounts = [
  { id: 'cash', name: 'Efectivo', type: 'CASH', defaultForMethods: ['CASH'] },
  {
    id: 'bank',
    name: 'Banco',
    type: 'BANK',
    defaultForMethods: ['TRANSFER', 'CARD'],
  },
];
const closing = (
  id: string,
  day: string,
  cash: number,
  bank: number,
  expectedTotalCOP = 0,
): ClosingInput => ({
  id,
  day,
  expectedTotalCOP,
  lines: [
    { accountId: 'cash', countedCOP: cash, expectedSnapshotCOP: null },
    { accountId: 'bank', countedCOP: bank, expectedSnapshotCOP: null },
  ],
});
const cop = (n: number) => `$${n}`;
const hintsFor = (
  rows: CashMovement[],
  closings: ClosingInput[],
  pending = 0,
  templates: Array<{ concept: string; amountCOP: number }> = [],
) => {
  const chain = computeChain(closings, rows, [], accounts);
  const entry = chain[chain.length - 1];
  return closingHints({
    entry,
    accounts,
    pendingSuggestedCOP: pending,
    templates,
    previous: chain.slice(0, -1),
    formatCOP: cop,
  });
};

describe('cierre de caja', () => {
  // Bella Chic, 3-nov-2026: Lynko decía 529.100; real 403.000 + 45.000.
  const history = [
    sale('2026-10-01', 1_786_400),
    expense('2026-10-02', 1_257_300),
  ];

  it('el primer cierre compara solo por total', () => {
    const [entry] = computeChain(
      [closing('c1', '2026-11-03', 403_000, 45_000, 529_100)],
      history,
      [],
      accounts,
    );
    expect(entry.expectedTotalCOP).toBe(529_100);
    expect(entry.countedTotalCOP).toBe(448_000);
    expect(entry.differenceCOP).toBe(-81_100);
    expect(entry.lines.every((l) => l.expectedCOP === null)).toBe(true);
  });

  it('la caja calculada más la diferencia da lo contado', () => {
    const chain = computeChain(
      [closing('c1', '2026-11-03', 403_000, 45_000)],
      history,
      [],
      accounts,
    );
    const rows = [...history, ...differenceRows(chain, dayEndCO)];
    const cash = rows.reduce(
      (s, r) => s + (r.direction === 'IN' ? r.amountCOP : -r.amountCOP),
      0,
    );
    expect(cash).toBe(448_000);
  });

  it('un gasto olvidado con fecha anterior reduce la diferencia, y la foto no cambia', () => {
    const [entry] = computeChain(
      [closing('c1', '2026-11-03', 403_000, 45_000, 529_100)],
      [...history, expense('2026-11-02', 50_000)],
      [],
      accounts,
    );
    expect(entry.differenceCOP).toBe(-31_100);
    expect(entry.differenceAtCloseCOP).toBe(-81_100);
  });

  it('un movimiento posterior al cierre no lo afecta', () => {
    const [entry] = computeChain(
      [closing('c1', '2026-11-03', 403_000, 45_000)],
      [...history, sale('2026-11-04', 90_000)],
      [],
      accounts,
    );
    expect(entry.differenceCOP).toBe(-81_100);
  });

  it('un faltante no se arrastra al cierre siguiente', () => {
    const chain = computeChain(
      [
        closing('c1', '2026-11-03', 403_000, 45_000),
        closing('c2', '2026-11-04', 503_000, 45_000),
      ],
      [...history, sale('2026-11-04', 100_000)],
      [],
      accounts,
    );
    expect(chain[0].differenceCOP).toBe(-81_100);
    expect(chain[1].differenceCOP).toBe(0);
    expect(chain[1].lines[0].expectedCOP).toBe(503_000);
  });

  it('desde el segundo cierre compara por cuenta y respeta traslados y medios', () => {
    const chain = computeChain(
      [
        closing('c1', '2026-11-03', 400_000, 50_000),
        closing('c2', '2026-11-05', 350_000, 200_000),
      ],
      [
        sale('2026-10-01', 450_000),
        sale('2026-11-04', 100_000, 'TRANSFER'),
        expense('2026-11-04', 10_000, { moneyAccountId: 'cash' }),
        expense('2026-11-04', 0),
      ],
      [
        {
          fromAccountId: 'cash',
          toAccountId: 'bank',
          amountCOP: 40_000,
          occurredAt: at('2026-11-05'),
        },
      ],
      accounts,
    );
    const [cashLine, bankLine] = chain[1].lines;
    expect(cashLine.expectedCOP).toBe(350_000);
    expect(bankLine.expectedCOP).toBe(190_000);
    expect(bankLine.differenceCOP).toBe(10_000);
    expect(chain[1].differenceCOP).toBe(10_000);
  });

  it('un gasto sin cuenta entra al total pero a ninguna cuenta', () => {
    const chain = computeChain(
      [
        closing('c1', '2026-11-03', 100_000, 0),
        closing('c2', '2026-11-04', 80_000, 0),
      ],
      [sale('2026-11-01', 100_000), expense('2026-11-04', 20_000)],
      [],
      accounts,
    );
    expect(chain[1].unassignedNetCOP).toBe(-20_000);
    expect(chain[1].differenceCOP).toBe(0);
    expect(chain[1].lines[0].differenceCOP).toBe(-20_000);
  });

  it('un gasto pagado por fuera con su aporte no mueve ninguna cuenta ni el total', () => {
    const chain = computeChain(
      [
        closing('c1', '2026-11-03', 100_000, 0),
        closing('c2', '2026-11-04', 100_000, 0),
      ],
      [
        sale('2026-11-01', 100_000),
        expense('2026-11-04', 30_000, { outsideBusiness: true }),
        {
          at: at('2026-11-04'),
          direction: 'IN',
          category: 'CAPITAL_CONTRIBUTION',
          origin: 'CAPITAL',
          amountCOP: 30_000,
          outsideBusiness: true,
        },
      ],
      [],
      accounts,
    );
    expect(chain[1].differenceCOP).toBe(0);
    expect(chain[1].lines[0].differenceCOP).toBe(0);
    expect(chain[1].unassignedNetCOP).toBe(0);
  });

  it('saldos actuales: lo contado más lo que se movió después', () => {
    const rows = [sale('2026-11-01', 100_000), sale('2026-11-05', 7_000)];
    const chain = computeChain(
      [closing('c1', '2026-11-03', 90_000, 5_000)],
      rows,
      [],
      accounts,
    );
    const now = currentBalances(chain[0], rows, [], accounts);
    expect(now?.balances.get('cash')).toBe(97_000);
    expect(now?.balances.get('bank')).toBe(5_000);
  });

  it('el desglose por cuenta suma al saldo y resta el gasto de su bolsillo', () => {
    const rows = [
      sale('2026-11-01', 100_000),
      sale('2026-11-05', 50_000),
      sale('2026-11-05', 80_000, 'TRANSFER'),
      expense('2026-11-05', 20_000, { moneyAccountId: 'cash' }),
      expense('2026-11-06', 30_000, { moneyAccountId: 'bank' }),
      expense('2026-11-06', 5_000),
    ];
    const transfers = [
      {
        fromAccountId: 'cash',
        toAccountId: 'bank',
        amountCOP: 10_000,
        occurredAt: at('2026-11-06'),
      },
    ];
    const chain = computeChain(
      [closing('c1', '2026-11-03', 90_000, 5_000)],
      rows,
      transfers,
      accounts,
    );
    const now = currentBalances(chain[0], rows, transfers, accounts)!;
    expect(now.details.get('cash')).toEqual({
      countedCOP: 90_000,
      salesInCOP: 50_000,
      otherInCOP: 0,
      outCOP: 20_000,
      transfersNetCOP: -10_000,
    });
    expect(now.balances.get('cash')).toBe(110_000);
    expect(now.details.get('bank')).toEqual({
      countedCOP: 5_000,
      salesInCOP: 80_000,
      otherInCOP: 0,
      outCOP: 30_000,
      transfersNetCOP: 10_000,
    });
    expect(now.balances.get('bank')).toBe(65_000);
    // El gasto sin cuenta no se le resta a ningún bolsillo.
    expect(now.unassignedNetCOP).toBe(-5_000);
  });

  it('un gasto anotado tarde con fecha posterior al conteo se resta de su cuenta', () => {
    const before = [sale('2026-11-01', 100_000)];
    const chain = computeChain(
      [closing('c1', '2026-11-03', 100_000, 0)],
      before,
      [],
      accounts,
    );
    // Se anotó días después del cierre, pero con fecha del 4.
    const rows = [
      ...before,
      expense('2026-11-04', 15_000, { moneyAccountId: 'cash' }),
    ];
    const now = currentBalances(chain[0], rows, [], accounts)!;
    expect(now.balances.get('cash')).toBe(85_000);
    expect(now.details.get('cash')?.outCOP).toBe(15_000);
  });
});

describe('cuentas día por día', () => {
  it('saldo al final de cada día, lo movido ese día y su cierre', () => {
    const rows = [
      sale('2026-11-01', 100_000),
      sale('2026-11-04', 40_000),
      sale('2026-11-04', 60_000, 'TRANSFER'),
      expense('2026-11-04', 15_000, { moneyAccountId: 'cash' }),
      expense('2026-11-05', 5_000, { moneyAccountId: 'bank' }),
      expense('2026-11-05', 2_000),
    ];
    const chain = computeChain(
      [closing('c1', '2026-11-03', 100_000, 0)],
      rows,
      [],
      accounts,
    );
    const [d5, d4, d3, d2] = accountsByDay(
      ['2026-11-05', '2026-11-04', '2026-11-03', '2026-11-02'],
      chain,
      rows,
      [],
      accounts,
    );
    // Antes del primer cierre no se sabe cuánto había.
    expect(d2.accounts[0].balanceCOP).toBeNull();
    // El día del cierre: lo contado.
    expect(d3.accounts.map((a) => a.balanceCOP)).toEqual([100_000, 0]);
    expect(d3.closings).toHaveLength(1);
    expect(d3.closings[0].countedTotalCOP).toBe(100_000);
    // Día 4: efectivo 100 + 40 − 15; banco 0 + 60.
    expect(d4.accounts.map((a) => a.balanceCOP)).toEqual([125_000, 60_000]);
    expect(d4.accounts[0]).toMatchObject({
      salesInCOP: 40_000,
      outCOP: 15_000,
    });
    expect(d4.closings).toHaveLength(0);
    // Día 5: banco − 5; el gasto sin cuenta no toca ningún bolsillo.
    expect(d5.accounts.map((a) => a.balanceCOP)).toEqual([125_000, 55_000]);
    expect(d5.unassignedNetCOP).toBe(-2_000);
  });
});

describe('cuadre: lo anotado tarde se sincroniza solo', () => {
  const closings = [
    closing('c1', '2026-11-03', 100_000, 0),
    closing('c2', '2026-11-05', 120_000, 0),
  ];
  const base = [sale('2026-11-01', 100_000), sale('2026-11-04', 60_000)];

  it('un gasto en efectivo anotado después explica el faltante del cierre', () => {
    // Contaron 120 y Lynko esperaba 160: faltan 40.
    const before = computeChain(closings, base, [], accounts);
    expect(before[1].lines[0].differenceCOP).toBe(-40_000);
    // Se anota el gasto que faltaba, en efectivo, con su fecha.
    const rows = [
      ...base,
      expense('2026-11-04', 40_000, { moneyAccountId: 'cash', label: 'Hielo' }),
    ];
    const after = computeChain(closings, rows, [], accounts);
    expect(after[1].lines[0].differenceCOP).toBe(0);
    const [d4] = accountsByDay(['2026-11-04'], after, rows, [], accounts);
    expect(d4.items).toEqual([
      expect.objectContaining({
        label: 'Hielo',
        accountId: 'cash',
        outsideBusiness: false,
      }),
    ]);
  });

  it('pagado del bolsillo del dueño se lista, pero no resta de ninguna cuenta', () => {
    const rows = [
      ...base,
      expense('2026-11-04', 40_000, { outsideBusiness: true, label: 'Nómina' }),
    ];
    const chain = computeChain(closings, rows, [], accounts);
    expect(chain[1].lines[0].differenceCOP).toBe(-40_000);
    const [d4] = accountsByDay(['2026-11-04'], chain, rows, [], accounts);
    expect(d4.accounts[0].outCOP).toBe(0);
    expect(d4.items[0]).toMatchObject({
      accountId: null,
      outsideBusiness: true,
    });
  });
});

describe('histórico por mes', () => {
  it('septiembre correcto, octubre con faltante y %, noviembre en curso', () => {
    const chain = computeChain(
      [
        closing('c1', '2026-09-30', 100_000, 0),
        closing('c2', '2026-10-31', 180_000, 0),
        closing('c3', '2026-11-02', 230_000, 0),
      ],
      [
        sale('2026-09-10', 100_000),
        sale('2026-10-10', 100_000),
        sale('2026-11-01', 50_000),
      ],
      [],
      accounts,
    );
    const months = monthlyHistory(chain, new Map(), '2026-11');
    const by = Object.fromEntries(months.map((m) => [m.month, m]));
    expect(by['2026-09'].status).toBe('OK');
    expect(by['2026-09'].includesFirstClosing).toBe(true);
    expect(by['2026-10'].status).toBe('SHORTAGE');
    expect(by['2026-10'].shortageCOP).toBe(20_000);
    expect(by['2026-10'].lossPct).toBe(20);
    expect(by['2026-11'].status).toBe('OK');
    expect(by['2026-11'].inProgress).toBe(true);
  });

  it('un faltante asumido sigue contando como pérdida aunque la diferencia ya sea 0', () => {
    const chain = computeChain(
      [closing('c1', '2026-10-31', 80_000, 0)],
      [sale('2026-10-10', 100_000), expense('2026-10-31', 20_000)],
      [],
      accounts,
    );
    expect(chain[0].differenceCOP).toBe(0);
    const [month] = monthlyHistory(chain, new Map([['c1', 20_000]]), '2026-10');
    expect(month.status).toBe('SHORTAGE');
    expect(month.shortageCOP).toBe(20_000);
    expect(month.lossPct).toBe(20);
    expect(month.correctClosings).toBe(0);
  });

  it('un mes sin cierres no aparece como correcto', () => {
    const chain = computeChain(
      [closing('c1', '2026-09-30', 0, 0)],
      [],
      [],
      accounts,
    );
    const months = monthlyHistory(chain, new Map(), '2026-11');
    expect(months.map((m) => m.status)).toEqual([
      'NO_CLOSINGS',
      'NO_CLOSINGS',
      'OK',
    ]);
  });

  it('bajo la tolerancia cuadra', () => {
    const chain = computeChain(
      [closing('c1', '2026-10-31', 99_500, 0)],
      [sale('2026-10-10', 100_000)],
      [],
      accounts,
    );
    expect(monthlyHistory(chain, new Map(), '2026-10')[0].status).toBe('OK');
  });
});

describe('qué pudo pasar', () => {
  const base = [sale('2026-11-01', 100_000)];
  const first = closing('c1', '2026-11-02', 100_000, 0);

  it('sin diferencia no inventa causas', () => {
    expect(hintsFor(base, [first])).toEqual([]);
  });

  it('diferencias opuestas: cuenta equivocada, aunque el total cuadre', () => {
    const hints = hintsFor(
      [...base, sale('2026-11-03', 50_000)],
      [first, closing('c2', '2026-11-03', 100_000, 50_000)],
    );
    expect(hints[0].code).toBe('WRONG_ACCOUNT');
  });

  it('el faltante es igual a un recurrente: alta confianza', () => {
    const hints = hintsFor(
      base,
      [first, closing('c2', '2026-11-03', 20_000, 0)],
      0,
      [{ concept: 'Arriendo', amountCOP: 80_000 }],
    );
    expect(hints[0].code).toBe('RECURRING_NOT_RECORDED');
    expect(hints[0].confidence).toBe('HIGH');
  });

  it('falta solo en efectivo', () => {
    const hints = hintsFor(base, [
      first,
      closing('c2', '2026-11-03', 70_000, 0),
    ]);
    expect(hints.map((h) => h.code)).toContain('CASH_ONLY');
  });

  it('el mismo gasto dos veces explica un sobrante', () => {
    const dup = { label: 'Bolsas' };
    const hints = hintsFor(
      [
        ...base,
        expense('2026-11-03', 15_000, dup),
        expense('2026-11-03', 15_000, dup),
      ],
      [first, closing('c2', '2026-11-03', 85_000, 0)],
    );
    expect(hints[0].code).toBe('DUPLICATE_EXPENSE');
  });

  it('sobrante con compras sin explicar', () => {
    const hints = hintsFor(
      base,
      [closing('c1', '2026-11-02', 300_000, 0)],
      200_000,
    );
    expect(hints[0].code).toBe('PENDING_FUNDING');
    expect(hints[0].confidence).toBe('HIGH');
  });

  it('faltantes seguidos', () => {
    const hints = hintsFor(base, [
      closing('c1', '2026-11-01', 90_000, 0),
      closing('c2', '2026-11-02', 80_000, 0),
      closing('c3', '2026-11-03', 70_000, 0),
    ]);
    const hint = hints.find((h) => h.code === 'REPEATED_SHORTAGE');
    expect(hint?.confidence).toBe('HIGH');
    expect(hint?.title).toContain('3');
  });
});

describe('collectedByMethod', () => {
  it('suma solo lo cobrado por ventas, por medio', () => {
    const at = new Date('2026-12-18T17:00:00Z');
    const base = { at, category: 'SALES' } as const;
    expect(
      collectedByMethod([
        {
          ...base,
          direction: 'IN',
          origin: 'SALES',
          amountCOP: 100,
          method: 'cash',
        },
        {
          ...base,
          direction: 'IN',
          origin: 'SALES',
          amountCOP: 50,
          method: 'CASH',
        },
        {
          ...base,
          direction: 'IN',
          origin: 'SALES',
          amountCOP: 400,
          method: 'TRANSFER',
        },
        { ...base, direction: 'IN', origin: 'SALES', amountCOP: 10 },
        { ...base, direction: 'OUT', origin: 'SALES', amountCOP: 70 },
        { ...base, direction: 'OUT', origin: 'EXPENSE', amountCOP: 30 },
      ]),
    ).toEqual([
      { method: 'TRANSFER', amountCOP: 400, count: 1 },
      { method: 'CASH', amountCOP: 150, count: 2 },
      { method: 'UNKNOWN', amountCOP: 10, count: 1 },
    ]);
  });
});

describe('jornadas y hora del cierre', () => {
  const co = (iso: string) => new Date(`${iso}:00-05:00`);
  const saleAt = (iso: string, amountCOP: number, method = 'CASH') => ({
    ...sale('2026-12-19', amountCOP, method),
    at: co(iso),
  });
  const shift = (id: string, day: string, at: string, cash: number) => ({
    ...closing(id, day, cash, 0),
    closedAt: co(at),
    kind: 'SHIFT',
  });

  it('lo vendido después de contar no descuadra ese cierre (Burgo, 19-dic)', () => {
    const rows = [
      saleAt('2026-12-19T11:00', 1_144_400),
      saleAt('2026-12-19T20:00', 2_140_400),
    ];
    const chain = computeChain(
      [shift('c1', '2026-12-19', '2026-12-19T15:00', 1_200_500)],
      rows,
      [],
      accounts,
    );
    expect(chain[0].differenceCOP).toBe(56_100);
    const now = currentBalances(chain[0], rows, [], accounts);
    expect(now?.balances.get('cash')).toBe(1_200_500 + 2_140_400);
  });

  it('dos jornadas el mismo día: cada una con lo suyo y sin repetir gastos', () => {
    const chain = computeChain(
      [
        shift('noche', '2026-12-19', '2026-12-20T01:00', 250_000),
        shift('tarde', '2026-12-19', '2026-12-19T15:00', 90_000),
      ],
      [
        saleAt('2026-12-19T12:30', 100_000),
        expense('2026-12-19', 10_000, { moneyAccountId: 'cash' }),
        saleAt('2026-12-19T22:00', 100_000),
        saleAt('2026-12-20T00:30', 60_000),
        saleAt('2026-12-20T02:00', 5_000),
      ],
      [],
      accounts,
    );
    expect(chain.map((c) => c.id)).toEqual(['tarde', 'noche']);
    expect(chain.map((c) => c.differenceCOP)).toEqual([0, 0]);
    expect(chain[1].openingCOP).toBe(90_000);
    expect(chain[1].collectedCOP).toBe(160_000);
    // La madrugada se suma a la jornada, no abre un día nuevo.
    expect(dailyBreakdown(chain[1].rows, chain[1].day)).toEqual([
      {
        day: '2026-12-19',
        cashSalesCOP: 160_000,
        otherSalesCOP: 0,
        expensesCOP: 0,
        otherNetCOP: 0,
      },
    ]);
  });

  it('un cierre semanal trae el detalle de cada día y suma lo mismo', () => {
    const chain = computeChain(
      [
        closing('c1', '2026-12-13', 100_000, 0),
        closing('c2', '2026-12-20', 130_000, 50_000),
      ],
      [
        sale('2026-12-10', 100_000),
        sale('2026-12-15', 40_000),
        sale('2026-12-16', 50_000, 'TRANSFER'),
        expense('2026-12-16', 10_000, { moneyAccountId: 'cash' }),
      ],
      [],
      accounts,
    );
    const days = dailyBreakdown(chain[1].rows, chain[1].day);
    expect(days.map((d) => d.day)).toEqual(['2026-12-15', '2026-12-16']);
    const moved = days.reduce(
      (s, d) =>
        s + d.cashSalesCOP + d.otherSalesCOP - d.expensesCOP + d.otherNetCOP,
      0,
    );
    expect(chain[1].openingCOP + moved).toBe(chain[1].expectedTotalCOP);
    expect(chain[1].differenceCOP).toBe(0);
  });
});

describe('base del cajón', () => {
  const drawer = [
    ...accounts,
    { id: 'coins', name: 'Monedas', type: 'CASH', defaultForMethods: [] },
  ];
  const lines = [
    { accountId: 'coins', countedCOP: 41_900 },
    { accountId: 'bank', countedCOP: 653_600 },
    { accountId: 'cash', countedCOP: 505_000 },
  ];

  it('guarda el resto del efectivo y deja las monedas en el cajón', () => {
    expect(splitBase(lines, drawer, 200_000)).toEqual({
      cashCOP: 546_900,
      moves: [{ accountId: 'cash', amountCOP: 346_900 }],
    });
  });

  it('sin base se guarda todo; con base igual a lo contado, nada', () => {
    expect(splitBase(lines, drawer, 0).moves).toEqual([
      { accountId: 'cash', amountCOP: 505_000 },
      { accountId: 'coins', amountCOP: 41_900 },
    ]);
    expect(splitBase(lines, drawer, 546_900).moves).toEqual([]);
  });

  it('deja los billetes y las monedas que se escribieron', () => {
    const keep: Record<string, number> = { coins: 32_000, cash: 200_000 };
    const kept = lines.map((l) => ({ ...l, keepCOP: keep[l.accountId] }));
    expect(splitBase(kept, drawer, 232_000).moves).toEqual([
      { accountId: 'cash', amountCOP: 305_000 },
      { accountId: 'coins', amountCOP: 9_900 },
    ]);
  });

  it('billetes y monedas descuadrados entre sí no son "cuenta equivocada"', () => {
    const base = (id: string, day: string, cash: number, coins: number) => ({
      id,
      day,
      expectedTotalCOP: 0,
      lines: [
        { accountId: 'cash', countedCOP: cash, expectedSnapshotCOP: null },
        { accountId: 'coins', countedCOP: coins, expectedSnapshotCOP: null },
      ],
    });
    const chain = computeChain(
      [
        base('c1', '2026-12-18', 100_000, 0),
        base('c2', '2026-12-19', 80_000, 20_000),
      ],
      [sale('2026-12-01', 100_000)],
      [],
      drawer,
    );
    const hints = closingHints({
      entry: chain[1],
      accounts: drawer,
      pendingSuggestedCOP: 0,
      templates: [],
      previous: [chain[0]],
      formatCOP: cop,
    });
    expect(hints).toEqual([]);
  });
});

describe('día por día con la madrugada', () => {
  it('la venta que el dueño movió sale en el día que eligió', () => {
    const days = dailyBreakdown([
      {
        ...sale('2026-12-20', 93_700),
        at: new Date('2026-12-20T13:08:00-05:00'),
        businessDay: '2026-12-19',
      },
    ]);
    expect(days.map((d) => d.day)).toEqual(['2026-12-19']);
  });

  it('lo cobrado a las 12:13 a. m. es del sábado; a las 5:00, del domingo', () => {
    const at = (iso: string, amountCOP: number): CashMovement => ({
      ...sale('2026-12-19', amountCOP),
      at: new Date(`${iso}:00.000-05:00`),
    });
    const days = dailyBreakdown([
      at('2026-12-19T22:00', 100),
      at('2026-12-20T00:13', 49_800),
      at('2026-12-20T05:00', 7),
    ]);
    expect(days.map((d) => [d.day, d.cashSalesCOP + d.otherSalesCOP])).toEqual([
      ['2026-12-19', 49_900],
      ['2026-12-20', 7],
    ]);
  });
});

describe('lo que queda por explicar', () => {
  it('un sobrante confirmado deja de estar pendiente, sin moverlo de la caja', () => {
    const [entry] = computeChain(
      [
        {
          id: 'c',
          day: '2026-12-20',
          expectedTotalCOP: 0,
          confirmedSurplusCOP: 170900,
          lines: [
            { accountId: 'a', countedCOP: 170900, expectedSnapshotCOP: null },
          ],
        },
      ],
      [],
      [],
      [],
    );
    expect(entry.differenceCOP).toBe(170900);
    expect(entry.pendingCOP).toBe(0);
    expect(monthlyHistory([entry], new Map(), '2026-12')[0]).toMatchObject({
      status: 'OK',
      correctClosings: 1,
      surplusCOP: 0,
    });
    const [row] = differenceRows([entry], () => new Date());
    expect(row).toMatchObject({ amountCOP: 170900, confirmedCOP: 170900 });
  });

  it('si después sobra más, o falta, lo nuevo sí queda pendiente', () => {
    expect(pendingDifference(200, 150)).toBe(50);
    expect(pendingDifference(100, 150)).toBe(0);
    expect(pendingDifference(-80, 150)).toBe(-80);
    expect(pendingDifference(-80)).toBe(-80);
  });
});

describe('banco con lo que entró hoy', () => {
  it('arma el saldo con lo que traía, sin volver a pedirlo', () => {
    const rows = [
      sale('2026-12-21', 974300, 'TRANSFER'),
      sale('2026-12-21', 847100, 'CASH'),
      expense('2026-12-21', 50000, { moneyAccountId: 'bank' }),
    ];
    const [, today] = computeChain(
      [
        closing('a', '2026-12-20', 200000, 2159200),
        closing('b', '2026-12-21', 1047100, 0),
      ],
      rows,
      [],
      accounts,
    );
    // Llegó todo: el saldo es lo que traía + lo cobrado − lo que salió.
    expect(balanceFromSalesIn(today, 'bank', 974300, accounts)).toBe(
      2159200 + 974300 - 50000,
    );
    // Faltó una transferencia de 30.000: el saldo baja eso.
    expect(balanceFromSalesIn(today, 'bank', 944300, accounts)).toBe(
      2159200 + 944300 - 50000,
    );
  });

  it('en el primer cierre no hay con qué armarlo', () => {
    const [first] = computeChain(
      [closing('a', '2026-12-20', 0, 0)],
      [sale('2026-12-20', 1000, 'TRANSFER')],
      [],
      accounts,
    );
    expect(balanceFromSalesIn(first, 'bank', 1000, accounts)).toBeNull();
  });
});

describe('pista de gasto repetido', () => {
  const codes = (second: Partial<CashMovement>) => {
    const rows = [
      expense('2026-12-19', 21000, { label: 'six', moneyAccountId: 'cash' }),
      expense('2026-12-19', 21000, { label: 'Six', ...second }),
    ];
    const [entry] = computeChain(
      [closing('c1', '2026-12-20', 100000, 0)],
      rows,
      [],
      accounts,
    );
    return closingHints({
      entry,
      accounts,
      pendingSuggestedCOP: 0,
      templates: [],
      previous: [],
      formatCOP: String,
    }).map((h) => h.code);
  };

  it('avisa si los dos salieron de la misma cuenta', () => {
    expect(codes({ moneyAccountId: 'cash' })).toContain('DUPLICATE_EXPENSE');
  });

  it('no avisa si se pagaron de sitios distintos', () => {
    expect(codes({ moneyAccountId: 'bank' })).not.toContain(
      'DUPLICATE_EXPENSE',
    );
    expect(codes({ outsideBusiness: true })).not.toContain('DUPLICATE_EXPENSE');
  });
});

describe('cobros de agenda por medios digitales', () => {
  it.each(['BREB', 'NEQUI', 'DAVIPLATA', 'QR', 'WALLET:Nu'])(
    '%s cae en la cuenta de las transferencias',
    (method) => {
      expect(rowAccount(sale('2026-12-20', 50000, method), accounts)).toBe(
        'bank',
      );
    },
  );

  it('efectivo sigue en efectivo, y mixto no se adivina', () => {
    expect(rowAccount(sale('2026-12-20', 50000, 'CASH'), accounts)).toBe(
      'cash',
    );
    expect(rowAccount(sale('2026-12-20', 50000, 'MIXED'), accounts)).toBeNull();
  });

  it('el desglose conserva el medio con el que se cobró', () => {
    const rows = [
      sale('2026-12-20', 50000, 'NEQUI'),
      sale('2026-12-20', 30000, 'TRANSFER'),
    ];
    expect(collectedByMethod(rows).map((r) => r.method)).toEqual([
      'NEQUI',
      'TRANSFER',
    ]);
  });
});

describe('un cierre de un día con días sin cerrar en medio', () => {
  const rows = [
    sale('2026-12-22', 400_000),
    sale('2026-12-22', 300_000, 'TRANSFER'),
    expense('2026-12-22', 30_000, { moneyAccountId: 'cash' }),
    sale('2026-12-23', 600_000),
    sale('2026-12-23', 100_000, 'TRANSFER'),
    expense('2026-12-23', 10_000, { moneyAccountId: 'cash' }),
  ];
  const first = closing('a', '2026-12-21', 200_000, 1_000_000);
  // 200.000 + 400.000 − 30.000 + 600.000 − 10.000
  const second = closing('b', '2026-12-23', 1_160_000, 1_400_000);
  const run = (kind?: string, extra: ClosingInput[] = []) =>
    computeChain([first, ...extra, { ...second, kind }], rows, [], accounts);

  it('muestra solo lo suyo y arrastra lo del día omitido', () => {
    const entry = run('DAY')[1];
    expect(entry.differenceCOP).toBe(0);
    expect(dailyBreakdown(entry.ownRows, entry.day)).toEqual([
      {
        day: '2026-12-23',
        cashSalesCOP: 600_000,
        otherSalesCOP: 100_000,
        expensesCOP: 10_000,
        otherNetCOP: 0,
      },
    ]);
    expect(entry.carried).toMatchObject({
      skippedDays: ['2026-12-22'],
      netCOP: 670_000,
      collectedCOP: 700_000,
      lines: [
        { accountId: 'cash', netCOP: 370_000 },
        { accountId: 'bank', netCOP: 300_000 },
      ],
    });
  });

  it('el gasto descuenta el día que se le puso', () => {
    const entry = run('DAY')[1];
    const spent = (list: CashMovement[]) =>
      list.filter((r) => r.direction === 'OUT').map((r) => r.amountCOP);
    expect(spent(entry.ownRows)).toEqual([10_000]);
    expect(entry.carried!.days[0].expensesCOP).toBe(30_000);
  });

  it('en el banco se escribe solo lo que entró ese día', () => {
    const entry = run('DAY')[1];
    expect(balanceFromSalesIn(entry, 'bank', 100_000, accounts)).toBe(
      1_400_000,
    );
  });

  it('cerrar después el día omitido lo saca del siguiente', () => {
    const late = closing('m', '2026-12-22', 570_000, 1_300_000);
    const chain = run('DAY', [late]);
    expect(chain.map((e) => e.id)).toEqual(['a', 'm', 'b']);
    expect(chain[2].carried).toBeNull();
    expect(chain[2].differenceCOP).toBe(0);
  });

  it('por semana o rango todo es del cierre', () => {
    const entry = run('WEEK')[1];
    expect(entry.carried).toBeNull();
    expect(entry.ownRows).toHaveLength(rows.length);
  });

  it('si no cuadra, avisa que puede venir del día omitido', () => {
    const chain = computeChain(
      [first, closing('b', '2026-12-23', 1_100_000, 1_400_000)],
      rows,
      [],
      accounts,
    );
    const codes = closingHints({
      entry: chain[1],
      accounts,
      pendingSuggestedCOP: 0,
      templates: [],
      previous: [chain[0]],
      formatCOP: cop,
    }).map((h) => h.code);
    expect(codes).toContain('SKIPPED_DAYS');
  });

  it('un día en que solo pagó el dueño no se pide cerrar', () => {
    const entry = computeChain(
      [first, second],
      [
        expense('2026-12-22', 50_000, { outsideBusiness: true }),
        sale('2026-12-23', 1_000),
      ],
      [],
      accounts,
    )[1];
    expect(entry.carried!.skippedDays).toEqual([]);
  });
});

describe('QR y transferencia en un cierre', () => {
  const qr = { ...sale('2026-12-23', 30_000, 'TRANSFER'), methodDetail: 'QR' };
  const wire = {
    ...sale('2026-12-23', 50_000, 'TRANSFER'),
    methodDetail: 'TRANSFER',
  };

  it('suman en la misma cuenta y se pueden ver aparte', () => {
    expect(collectedByMethod([qr, wire])).toEqual([
      {
        method: 'TRANSFER',
        amountCOP: 80_000,
        count: 2,
        parts: [
          { method: 'TRANSFER', amountCOP: 50_000, count: 1 },
          { method: 'QR', amountCOP: 30_000, count: 1 },
        ],
      },
    ]);
    expect(rowAccount(qr, accounts)).toBe('bank');
  });

  it('sin detalle no inventa partes', () => {
    expect(collectedByMethod([sale('2026-12-23', 10, 'TRANSFER')])).toEqual([
      { method: 'TRANSFER', amountCOP: 10, count: 1 },
    ]);
  });
});

describe('devoluciones a clientes', () => {
  const refund = (day: string, amountCOP: number, method?: string) => ({
    at: at(day),
    direction: 'OUT' as const,
    category: 'SALES_REFUND',
    origin: 'SALES' as const,
    amountCOP,
    method,
  });

  it('salen de la cuenta de su medio, y sin medio quedan sin cuenta', () => {
    expect(rowAccount(refund('2026-12-02', 1), accounts)).toBeNull();
    expect(rowAccount(refund('2026-12-02', 1, 'CASH'), accounts)).toBe('cash');
    expect(rowAccount(refund('2026-12-02', 1, 'NEQUI'), accounts)).toBe('bank');
  });

  it('devolver un pago de un cierre viejo baja la caja de hoy, no la de ese día', () => {
    const chain = computeChain(
      [closing('a', '2026-12-01', 75000, 0), closing('b', '2026-12-02', 0, 0)],
      [sale('2026-12-01', 75000), refund('2026-12-02', 75000, 'CASH')],
      [],
      accounts,
    );
    expect(chain.map((e) => e.differenceCOP)).toEqual([0, 0]);
    expect(chain[1].lines[0].expectedCOP).toBe(0);
  });
});
