import {
  addCalendarDaysCO,
  calendarDayCO,
  dayEndCO,
} from '../common/date.util';
import {
  businessDayEnd,
  businessDayOf,
  covers,
  isDateOnly,
} from './closing-window';
import type { CashMovement } from './finance.service';

/**
 * El cálculo del cierre de caja, sin base de datos.
 * Docs: docs/PLAN_CAJA_REAL_CIERRES_Y_CUENTAS.md
 *
 * LA DIFERENCIA SE RECALCULA, NO SE GUARDA. Cada cierre parte de lo último que
 * alguien contó, más lo que se movió desde entonces. Así, anotar hoy un gasto
 * olvidado con fecha de ayer reduce el descuadre de ayer sin ningún paso extra,
 * y un faltante de ayer no se repite hoy.
 */

/** Por debajo de esto, una cuenta "cuadra": nadie cuenta monedas de $50. */
export const CASH_TOLERANCE_COP = 1000;

export const CASH_DIFFERENCE_CATEGORY = 'CASH_DIFFERENCE';
export const CASH_SHORTAGE_CATEGORY = 'CASH_SHORTAGE';

export interface ClosingAccount {
  id: string;
  name: string;
  type: string;
  defaultForMethods: string[];
}

export interface ClosingInput {
  id: string;
  day: string;
  /** Cuándo se contó. Sin él, el final del día. */
  closedAt?: Date;
  kind?: string | null;
  expectedTotalCOP: number;
  /** Sobrante que el dueño confirmó sin saber de dónde salió. */
  confirmedSurplusCOP?: number;
  lines: Array<{
    accountId: string;
    countedCOP: number;
    expectedSnapshotCOP: number | null;
  }>;
}

export interface TransferInput {
  fromAccountId: string;
  toAccountId: string;
  amountCOP: number;
  occurredAt: Date;
}

export interface ChainLine {
  accountId: string;
  countedCOP: number;
  /** null en el primer cierre: el histórico no dice de qué cuenta salió cada gasto. */
  expectedCOP: number | null;
  differenceCOP: number | null;
  expectedSnapshotCOP: number | null;
}

export interface ChainEntry {
  id: string;
  day: string;
  previousDay: string | null;
  closedAt: Date;
  previousClosedAt: Date | null;
  kind: string;
  isFirst: boolean;
  /** Con cuánto arrancó: lo que se contó en el cierre anterior. */
  openingCOP: number;
  countedTotalCOP: number;
  /** Lo esperado HOY, con los movimientos actuales. */
  expectedTotalCOP: number;
  differenceCOP: number;
  /** De la diferencia, lo que nadie ha explicado ni confirmado. */
  pendingCOP: number;
  /** Lo esperado cuando se cerró: la foto de auditoría. */
  expectedAtCloseCOP: number;
  differenceAtCloseCOP: number;
  /** Cobrado por ventas en lo que abarca este cierre: la base del % de pérdida. */
  collectedCOP: number;
  /** Lo que se movió sin decir de qué cuenta: entra al total, no a una cuenta. */
  unassignedNetCOP: number;
  lines: ChainLine[];
  /** Todo lo que se movió desde el cierre anterior: de aquí sale lo esperado. */
  rows: CashMovement[];
  /** Lo del día que se cierra. Por semana o rango es igual a `rows`. */
  ownRows: CashMovement[];
  /** Lo de antes de ese día que nadie contó. null = no quedó nada en medio. */
  carried: CarriedOver | null;
}

/**
 * Días sin cerrar en medio de dos cierres. Un cierre de un día solo muestra lo
 * suyo; esto se suma a "había al empezar" para que la cuenta siga completa.
 */
export interface CarriedOver {
  days: DayBreakdown[];
  /** Los que no tienen ningún cierre: se pueden cerrar después u omitir. */
  skippedDays: string[];
  /** Entró menos salió. */
  netCOP: number;
  collectedCOP: number;
  /** Cuánto cambió cada cuenta en esos días, con traslados. */
  lines: Array<{ accountId: string; netCOP: number }>;
}

const net = (row: CashMovement) =>
  row.direction === 'IN' ? row.amountCOP : -row.amountCOP;

/**
 * Lo que queda por explicar. Confirmar un sobrante no inventa un movimiento: la
 * diferencia sigue ahí, pero deja de pedir que alguien la revise. Si después
 * sobra más, o resulta que falta, eso nuevo sí vuelve a quedar pendiente.
 */
export function pendingDifference(
  differenceCOP: number,
  confirmedSurplusCOP = 0,
): number {
  return differenceCOP > 0
    ? Math.max(0, differenceCOP - confirmedSurplusCOP)
    : differenceCOP;
}

/** Cuánto entró por ventas con cada medio: contra esto se cuenta la caja. */
export interface MethodTotal {
  method: string;
  amountCOP: number;
  count: number;
}

export function collectedByMethod(
  rows: CashMovement[],
): Array<MethodTotal & { parts?: MethodTotal[] }> {
  const byMethod = new Map<string, Map<string, MethodTotal>>();
  for (const row of rows) {
    if (row.origin !== 'SALES' || row.direction !== 'IN') continue;
    const method = row.method?.toUpperCase() ?? 'UNKNOWN';
    const detail = row.methodDetail ?? method;
    const parts = byMethod.get(method) ?? new Map<string, MethodTotal>();
    const item = parts.get(detail) ?? {
      method: detail,
      amountCOP: 0,
      count: 0,
    };
    item.amountCOP += row.amountCOP;
    item.count += 1;
    parts.set(detail, item);
    byMethod.set(method, parts);
  }
  const bySize = (a: MethodTotal, b: MethodTotal) => b.amountCOP - a.amountCOP;
  return [...byMethod]
    .map(([method, details]) => {
      const parts = [...details.values()].sort(bySize);
      return {
        method,
        amountCOP: parts.reduce((s, p) => s + p.amountCOP, 0),
        count: parts.reduce((s, p) => s + p.count, 0),
        // Solo si dice algo más que el medio: QR dentro de transferencias.
        ...(parts.some((p) => p.method !== method) ? { parts } : {}),
      };
    })
    .sort(bySize);
}

/**
 * Medios digitales que solo usa la agenda. Son transferencias: caen donde caen
 * ellas, sin perder el nombre con el que se cobró.
 */
function accountMethod(method: string): string {
  const m = method.toUpperCase();
  return ['BREB', 'NEQUI', 'DAVIPLATA', 'QR'].includes(m) ||
    m.startsWith('WALLET:')
    ? 'TRANSFER'
    : m;
}

/**
 * Un cobro sin cuenta explícita cae en la cuenta por defecto de su medio. Lo que
 * se le devuelve a un cliente sale de la misma forma.
 */
export function rowAccount(
  row: CashMovement,
  accounts: ClosingAccount[],
): string | null {
  if (row.moneyAccountId) return row.moneyAccountId;
  if (row.origin !== 'SALES' || !row.method) return null;
  const method = accountMethod(row.method);
  return accounts.find((a) => a.defaultForMethods.includes(method))?.id ?? null;
}

/** Cuánto se movió cada cuenta en unas filas, y cuánto quedó sin cuenta. */
function netByAccount(
  rows: CashMovement[],
  transfers: TransferInput[],
  accounts: ClosingAccount[],
) {
  const byAccount = new Map<string, number>();
  const add = (id: string, amount: number) =>
    byAccount.set(id, (byAccount.get(id) ?? 0) + amount);
  let unassignedNetCOP = 0;
  for (const row of rows) {
    // Lo pagado por fuera no tocó ninguna cuenta del negocio.
    if (row.outsideBusiness) continue;
    const account = rowAccount(row, accounts);
    if (account) add(account, net(row));
    else unassignedNetCOP += net(row);
  }
  for (const t of transfers) {
    add(t.fromAccountId, -t.amountCOP);
    add(t.toAccountId, t.amountCOP);
  }
  return { byAccount, unassignedNetCOP };
}

/** Lo que abarca un cierre: ya estaba al contar, y el anterior no lo tenía. */
function inWindow(
  at: Date,
  previous: { day: string; closedAt: Date } | null,
  current: { day: string; closedAt: Date },
) {
  return covers(current, at) && !(previous && covers(previous, at));
}

/** Los cierres por semana o rango abarcan varios días a propósito. */
const coversOneDay = (kind?: string | null) =>
  !kind || kind === 'DAY' || kind === 'SHIFT';

const instantDay = (at: Date) =>
  isDateOnly(at) ? calendarDayCO(at) : businessDayOf(at);

/** Una cuenta cobrada a las 12:13 a. m. es de lo vendido esa noche. */
const rowDay = (row: CashMovement) => row.businessDay ?? instantDay(row.at);

/** Aparta lo que es de días anteriores al que se está cerrando. */
function splitCarried(
  closing: { day: string; kind?: string | null },
  previous: { day: string } | null,
  rows: CashMovement[],
  transfers: TransferInput[],
  accounts: ClosingAccount[],
): Pick<ChainEntry, 'ownRows' | 'carried'> {
  // El primer cierre recoge todo el historial: no hay un "antes" que apartar.
  if (!previous || !coversOneDay(closing.kind)) {
    return { ownRows: rows, carried: null };
  }
  const before = rows.filter((r) => rowDay(r) < closing.day);
  const moved = transfers.filter((t) => instantDay(t.occurredAt) < closing.day);
  if (!before.length && !moved.length) return { ownRows: rows, carried: null };
  // Lo que pagó el dueño no toca la caja: ese día no hay plata que contar.
  const touched = new Set(before.filter((r) => !r.outsideBusiness).map(rowDay));
  const { byAccount } = netByAccount(before, moved, accounts);
  return {
    ownRows: rows.filter((r) => rowDay(r) >= closing.day),
    carried: {
      days: dailyBreakdown(before),
      skippedDays: [...touched].filter((d) => d > previous.day).sort(),
      netCOP: before.reduce((s, r) => s + net(r), 0),
      collectedCOP: before
        .filter((r) => r.origin === 'SALES')
        .reduce((s, r) => s + net(r), 0),
      lines: [...byAccount].map(([accountId, netCOP]) => ({
        accountId,
        netCOP,
      })),
    },
  };
}

/** Recorre los cierres en orden: cada uno parte de lo que contó el anterior. */
export function computeChain(
  closings: ClosingInput[],
  rows: CashMovement[],
  transfers: TransferInput[],
  accounts: ClosingAccount[],
): ChainEntry[] {
  const sorted = closings
    .map((c) => ({ ...c, closedAt: c.closedAt ?? dayEndCO(c.day) }))
    .sort((a, b) => a.closedAt.getTime() - b.closedAt.getTime());
  // La diferencia misma nunca entra a calcular lo esperado.
  const base = rows.filter((r) => r.origin !== 'RECONCILIATION');
  const entries: ChainEntry[] = [];

  sorted.forEach((closing, index) => {
    const previous = index > 0 ? sorted[index - 1] : null;
    const windowRows = base.filter((r) => inWindow(r.at, previous, closing));
    const windowTransfers = transfers.filter((t) =>
      inWindow(t.occurredAt, previous, closing),
    );
    const { byAccount, unassignedNetCOP } = netByAccount(
      windowRows,
      windowTransfers,
      accounts,
    );
    const previousTotal =
      previous?.lines.reduce((s, l) => s + l.countedCOP, 0) ?? 0;
    const movedCOP = windowRows.reduce((s, r) => s + net(r), 0);
    const countedTotalCOP = closing.lines.reduce((s, l) => s + l.countedCOP, 0);
    const expectedTotalCOP = previousTotal + movedCOP;
    const differenceCOP = countedTotalCOP - expectedTotalCOP;

    entries.push({
      id: closing.id,
      day: closing.day,
      previousDay: previous?.day ?? null,
      closedAt: closing.closedAt,
      previousClosedAt: previous?.closedAt ?? null,
      kind: closing.kind ?? 'DAY',
      isFirst: !previous,
      openingCOP: previousTotal,
      countedTotalCOP,
      expectedTotalCOP,
      differenceCOP,
      pendingCOP: pendingDifference(differenceCOP, closing.confirmedSurplusCOP),
      expectedAtCloseCOP: closing.expectedTotalCOP,
      differenceAtCloseCOP: countedTotalCOP - closing.expectedTotalCOP,
      collectedCOP: windowRows
        .filter((r) => r.origin === 'SALES')
        .reduce((s, r) => s + net(r), 0),
      unassignedNetCOP,
      lines: closing.lines.map((line) => {
        const before = previous?.lines.find(
          (l) => l.accountId === line.accountId,
        );
        const expectedCOP = previous
          ? (before?.countedCOP ?? 0) + (byAccount.get(line.accountId) ?? 0)
          : null;
        return {
          accountId: line.accountId,
          countedCOP: line.countedCOP,
          expectedCOP,
          differenceCOP:
            expectedCOP === null ? null : line.countedCOP - expectedCOP,
          expectedSnapshotCOP: line.expectedSnapshotCOP,
        };
      }),
      rows: windowRows,
      ...splitCarried(closing, previous, windowRows, windowTransfers, accounts),
    });
  });
  return entries;
}

/** Lo cobrado por ventas que cayó en una cuenta el día (o el rango) del cierre. */
export function salesInto(
  entry: ChainEntry,
  accountId: string,
  accounts: ClosingAccount[],
): number {
  return entry.ownRows
    .filter(
      (r) =>
        r.origin === 'SALES' &&
        r.direction === 'IN' &&
        !r.outsideBusiness &&
        rowAccount(r, accounts) === accountId,
    )
    .reduce((s, r) => s + r.amountCOP, 0);
}

/**
 * Del "entró ese día" al saldo: lo que Lynko esperaba en la cuenta, cambiando lo
 * cobrado por lo que se dijo que llegó. Así solo se revisan las transferencias
 * de clientes; gastos y traslados de esa cuenta se toman como anotados.
 */
export function balanceFromSalesIn(
  entry: ChainEntry,
  accountId: string,
  salesInCOP: number,
  accounts: ClosingAccount[],
): number | null {
  const line = entry.lines.find((l) => l.accountId === accountId);
  if (!line || line.expectedCOP === null) return null;
  return line.expectedCOP - salesInto(entry, accountId, accounts) + salesInCOP;
}

/** Las filas de plata que representan cada diferencia, para sumarlas a la caja. */
export function differenceRows(chain: ChainEntry[], at: (day: string) => Date) {
  return chain
    .filter((entry) => entry.differenceCOP !== 0)
    .map(
      (entry): CashMovement => ({
        at: at(entry.day),
        direction: entry.differenceCOP > 0 ? 'IN' : 'OUT',
        category: CASH_DIFFERENCE_CATEGORY,
        origin: 'RECONCILIATION',
        amountCOP: Math.abs(entry.differenceCOP),
        refId: entry.id,
        confirmedCOP: entry.differenceCOP - entry.pendingCOP,
      }),
    );
}

/**
 * De dónde sale lo que se guarda al dejar una base. Primero de donde caen las
 * ventas en efectivo: así en el cajón quedan las monedas, que sirven de vueltas.
 */
export function splitBase(
  lines: Array<{ accountId: string; countedCOP: number; keepCOP?: number }>,
  accounts: ClosingAccount[],
  baseCOP: number,
): {
  cashCOP: number;
  moves: Array<{ accountId: string; amountCOP: number }>;
} {
  const cash = lines
    .map((line) => ({
      ...line,
      account: accounts.find((a) => a.id === line.accountId),
    }))
    .filter((line) => line.account?.type === 'CASH')
    .sort(
      (a, b) =>
        Number(b.account!.defaultForMethods.includes('CASH')) -
        Number(a.account!.defaultForMethods.includes('CASH')),
    );
  const cashCOP = cash.reduce((s, l) => s + l.countedCOP, 0);
  // Dijo cuánto deja en billetes y cuánto en monedas: se respeta tal cual.
  if (cash.length > 0 && cash.every((l) => l.keepCOP !== undefined)) {
    return {
      cashCOP,
      moves: cash
        .map((l) => ({
          accountId: l.accountId,
          amountCOP: l.countedCOP - l.keepCOP!,
        }))
        .filter((m) => m.amountCOP > 0),
    };
  }
  let rest = Math.max(0, cashCOP - baseCOP);
  const moves: Array<{ accountId: string; amountCOP: number }> = [];
  for (const line of cash) {
    const amountCOP = Math.min(rest, Math.max(0, line.countedCOP));
    if (amountCOP > 0) moves.push({ accountId: line.accountId, amountCOP });
    rest -= amountCOP;
  }
  return { cashCOP, moves };
}

/** De qué está hecho el saldo de una cuenta: contado + entradas − salidas ± traslados. */
export interface AccountBalanceDetail {
  countedCOP: number;
  /** Ventas cobradas por el medio de la cuenta (o asignadas a ella). */
  salesInCOP: number;
  /** Otras entradas: aportes, préstamos. */
  otherInCOP: number;
  /** Gastos, devoluciones y retiros que salieron de la cuenta. */
  outCOP: number;
  /** Traslados: lo que llegó menos lo que salió hacia otra cuenta. */
  transfersNetCOP: number;
}

export type AccountMoves = Omit<AccountBalanceDetail, 'countedCOP'>;

/** Entradas, salidas y traslados de cada cuenta en unas filas. */
function movesByAccount(
  rows: CashMovement[],
  transfers: TransferInput[],
  accounts: ClosingAccount[],
): Map<string, AccountMoves> {
  const moves = new Map<string, AccountMoves>(
    accounts.map((a) => [
      a.id,
      { salesInCOP: 0, otherInCOP: 0, outCOP: 0, transfersNetCOP: 0 },
    ]),
  );
  for (const row of rows) {
    if (row.outsideBusiness) continue;
    const m = moves.get(rowAccount(row, accounts) ?? '');
    if (!m) continue;
    if (row.direction === 'OUT') m.outCOP += row.amountCOP;
    else if (row.origin === 'SALES') m.salesInCOP += row.amountCOP;
    else m.otherInCOP += row.amountCOP;
  }
  for (const t of transfers) {
    const from = moves.get(t.fromAccountId);
    const to = moves.get(t.toAccountId);
    if (from) from.transfersNetCOP -= t.amountCOP;
    if (to) to.transfersNetCOP += t.amountCOP;
  }
  return moves;
}

export interface AccountsDay {
  day: string;
  accounts: Array<
    AccountMoves & {
      accountId: string;
      /** Saldo al final del día; null si todavía no había ningún cierre. */
      balanceCOP: number | null;
    }
  >;
  /** Lo que se movió ese día sin decir de qué cuenta. */
  unassignedNetCOP: number;
  /**
   * Cada gasto, retiro o aporte del día y de dónde salió: el cuadre los lista
   * por cuenta, aparte lo pagado por fuera y lo que nadie dijo.
   */
  items: Array<{
    refId: string | null;
    direction: 'IN' | 'OUT';
    category: string;
    label: string | null;
    amountCOP: number;
    /** null = sin decir de qué cuenta. */
    accountId: string | null;
    /** Lo pagó el dueño de su bolsillo: no resta de ninguna cuenta. */
    outsideBusiness: boolean;
  }>;
  /** Los cierres que se hicieron ese día, en orden. */
  closings: Array<{
    id: string;
    closedAt: Date;
    kind: string;
    countedTotalCOP: number;
    expectedTotalCOP: number;
    differenceCOP: number;
    lines: Array<{
      accountId: string;
      countedCOP: number;
      expectedCOP: number | null;
      differenceCOP: number | null;
    }>;
  }>;
}

/**
 * Lo acumulado en cada cuenta desde el primer movimiento hasta el final de un
 * día, sin ningún conteo: como arranca el primer cierre ("desde el inicio").
 */
export function balancesFromZero(
  day: string,
  rows: CashMovement[],
  transfers: TransferInput[],
  accounts: ClosingAccount[],
): Map<string, number> {
  const end = { day, closedAt: businessDayEnd(day) };
  const { byAccount } = netByAccount(
    rows.filter((r) => r.origin !== 'RECONCILIATION' && covers(end, r.at)),
    transfers.filter((t) => covers(end, t.occurredAt)),
    accounts,
  );
  return byAccount;
}

/**
 * Cuánto había en cada cuenta al final de cada día: lo contado en el último
 * cierre hecho hasta ese día, más lo que se movió después hasta el cierre del
 * día del negocio (5 a. m. del siguiente). Igual que el saldo de hoy, pero
 * congelado en cada fecha.
 */
export function accountsByDay(
  days: string[],
  chain: ChainEntry[],
  rows: CashMovement[],
  transfers: TransferInput[],
  accounts: ClosingAccount[],
): AccountsDay[] {
  const base = rows.filter((r) => r.origin !== 'RECONCILIATION');
  const endOf = (day: string) => ({ day, closedAt: businessDayEnd(day) });
  return days.map((day) => {
    const end = endOf(day);
    const prevEnd = endOf(addCalendarDaysCO(day, -1));
    const inDay = (at: Date) => covers(end, at) && !covers(prevEnd, at);
    const dayRows = base.filter((r) => inDay(r.at));
    const dayTransfers = transfers.filter((t) => inDay(t.occurredAt));
    const dayMoves = movesByAccount(dayRows, dayTransfers, accounts);
    const unassignedNetCOP = netByAccount(
      dayRows,
      [],
      accounts,
    ).unassignedNetCOP;

    const last =
      [...chain]
        .reverse()
        .find((e) => e.closedAt.getTime() <= end.closedAt.getTime()) ?? null;
    let balances: Map<string, number> | null = null;
    if (last) {
      const since = base.filter(
        (r) => !covers(last, r.at) && covers(end, r.at),
      );
      const sinceTransfers = transfers.filter(
        (t) => !covers(last, t.occurredAt) && covers(end, t.occurredAt),
      );
      const { byAccount } = netByAccount(since, sinceTransfers, accounts);
      balances = new Map(
        accounts.map((a) => [
          a.id,
          (last.lines.find((l) => l.accountId === a.id)?.countedCOP ?? 0) +
            (byAccount.get(a.id) ?? 0),
        ]),
      );
    }

    return {
      day,
      accounts: accounts.map((a) => ({
        accountId: a.id,
        balanceCOP: balances?.get(a.id) ?? null,
        ...dayMoves.get(a.id)!,
      })),
      unassignedNetCOP,
      items: dayRows
        .filter((r) => r.origin !== 'SALES' || r.direction === 'OUT')
        .map((r) => ({
          refId: r.refId ?? null,
          direction: r.direction,
          category: r.category,
          label: r.label ?? null,
          amountCOP: r.amountCOP,
          accountId: r.outsideBusiness ? null : rowAccount(r, accounts),
          outsideBusiness: r.outsideBusiness === true,
        })),
      closings: chain
        .filter((e) => e.day === day)
        .map((e) => ({
          id: e.id,
          closedAt: e.closedAt,
          kind: e.kind,
          countedTotalCOP: e.countedTotalCOP,
          expectedTotalCOP: e.expectedTotalCOP,
          differenceCOP: e.differenceCOP,
          lines: e.lines.map((l) => ({
            accountId: l.accountId,
            countedCOP: l.countedCOP,
            expectedCOP: l.expectedCOP,
            differenceCOP: l.differenceCOP,
          })),
        })),
    };
  });
}

/**
 * Saldo de cada cuenta hoy: lo último contado más lo que se movió después.
 * "Después" va por la FECHA del movimiento, no por cuándo se anotó: un gasto
 * anotado tarde pero fechado después del último conteo también se resta.
 */
export function currentBalances(
  last: ChainEntry | null,
  rows: CashMovement[],
  transfers: TransferInput[],
  accounts: ClosingAccount[],
) {
  if (!last) return null;
  const since = rows.filter(
    (r) => r.origin !== 'RECONCILIATION' && !covers(last, r.at),
  );
  const sinceTransfers = transfers.filter((t) => !covers(last, t.occurredAt));
  const { byAccount, unassignedNetCOP } = netByAccount(
    since,
    sinceTransfers,
    accounts,
  );
  const details = new Map<string, AccountBalanceDetail>();
  const moves = movesByAccount(since, sinceTransfers, accounts);
  for (const account of accounts) {
    details.set(account.id, {
      countedCOP:
        last.lines.find((l) => l.accountId === account.id)?.countedCOP ?? 0,
      ...moves.get(account.id)!,
    });
  }
  const balances = new Map<string, number>();
  for (const account of accounts) {
    const counted = details.get(account.id)!.countedCOP;
    balances.set(account.id, counted + (byAccount.get(account.id) ?? 0));
  }
  return { balances, details, unassignedNetCOP };
}

export interface DayBreakdown {
  day: string;
  /** Ventas cobradas en efectivo. */
  cashSalesCOP: number;
  /** Ventas cobradas por transferencia, tarjeta y demás medios. */
  otherSalesCOP: number;
  expensesCOP: number;
  /** Aportes, préstamos, retiros y devoluciones: entra menos sale. */
  otherNetCOP: number;
}

/**
 * Qué se movió cada día, del más viejo al más reciente. Con `closingDay`, la
 * madrugada que entró en ese cierre se suma a su día y no abre uno nuevo.
 */
export function dailyBreakdown(
  rows: CashMovement[],
  closingDay?: string,
): DayBreakdown[] {
  const days = new Map<string, DayBreakdown>();
  for (const row of rows) {
    if (row.origin === 'RECONCILIATION') continue;
    const own = rowDay(row);
    const day = closingDay && own > closingDay ? closingDay : own;
    const item = days.get(day) ?? {
      day,
      cashSalesCOP: 0,
      otherSalesCOP: 0,
      expensesCOP: 0,
      otherNetCOP: 0,
    };
    if (row.category === 'SALES' && row.direction === 'IN') {
      if (row.method?.toUpperCase() === 'CASH') {
        item.cashSalesCOP += row.amountCOP;
      } else {
        item.otherSalesCOP += row.amountCOP;
      }
    } else if (row.origin === 'EXPENSE') {
      item.expensesCOP += row.amountCOP;
    } else {
      item.otherNetCOP += net(row);
    }
    days.set(day, item);
  }
  return [...days.values()].sort((a, b) => a.day.localeCompare(b.day));
}

// ─── Histórico por mes ───────────────────────────────────────────────────────

export type MonthStatus = 'OK' | 'SHORTAGE' | 'SURPLUS' | 'NO_CLOSINGS';

export interface MonthSummary {
  month: string;
  status: MonthStatus;
  inProgress: boolean;
  closings: number;
  correctClosings: number;
  /** Lo que faltó: sin explicar + lo que se asumió como pérdida. */
  shortageCOP: number;
  /** De eso, lo que se asumió como gasto "Faltante de caja". */
  assumedCOP: number;
  surplusCOP: number;
  collectedCOP: number;
  /** Faltante sobre lo cobrado. null si no hay cobros para comparar. */
  lossPct: number | null;
  /** Trae el primer cierre, que abarca todo el histórico anterior. */
  includesFirstClosing: boolean;
}

function nextMonth(month: string) {
  const [y, m] = month.split('-').map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
}

/**
 * "Septiembre correcto, octubre con descuadre de X (Y%)". Del primer cierre a
 * hoy, sin saltarse meses: un mes sin cierres no es un mes que cuadró.
 *
 * Lo asumido como faltante vuelve a sumarse: al asumirlo la diferencia queda en
 * cero, pero esa plata se perdió y el mes no puede aparecer como correcto.
 */
export function monthlyHistory(
  chain: ChainEntry[],
  assumedByClosing: Map<string, number>,
  currentMonth: string,
): MonthSummary[] {
  if (!chain.length) return [];
  const months = new Map<string, MonthSummary>();
  const blank = (month: string): MonthSummary => ({
    month,
    status: 'NO_CLOSINGS',
    inProgress: month === currentMonth,
    closings: 0,
    correctClosings: 0,
    shortageCOP: 0,
    assumedCOP: 0,
    surplusCOP: 0,
    collectedCOP: 0,
    lossPct: null,
    includesFirstClosing: false,
  });
  let cursor = chain[0].day.slice(0, 7);
  while (cursor <= currentMonth) {
    months.set(cursor, blank(cursor));
    cursor = nextMonth(cursor);
  }
  for (const entry of chain) {
    const month = entry.day.slice(0, 7);
    const row = months.get(month) ?? blank(month);
    months.set(month, row);
    const assumed = assumedByClosing.get(entry.id) ?? 0;
    const open =
      Math.abs(entry.pendingCOP) > CASH_TOLERANCE_COP ? entry.pendingCOP : 0;
    row.closings += 1;
    row.assumedCOP += assumed;
    row.shortageCOP += assumed + Math.max(0, -open);
    row.surplusCOP += Math.max(0, open);
    row.collectedCOP += entry.collectedCOP;
    if (open === 0 && assumed === 0) row.correctClosings += 1;
    if (entry.isFirst) row.includesFirstClosing = true;
  }
  for (const row of months.values()) {
    if (row.closings === 0) continue;
    row.status =
      row.shortageCOP > 0 ? 'SHORTAGE' : row.surplusCOP > 0 ? 'SURPLUS' : 'OK';
    row.lossPct =
      row.collectedCOP > 0
        ? Math.round((row.shortageCOP / row.collectedCOP) * 10000) / 100
        : null;
  }
  return [...months.values()].sort((a, b) => b.month.localeCompare(a.month));
}

// ─── ¿Qué pudo pasar? ────────────────────────────────────────────────────────

export type HintConfidence = 'HIGH' | 'MEDIUM' | 'LOW';
export type HintAction =
  | 'EXPENSE'
  | 'WITHDRAWAL'
  | 'LOAN'
  | 'SALES'
  | 'ASSIGN'
  | 'SUGGESTIONS'
  | 'NONE';

export interface ClosingHint {
  code: string;
  confidence: HintConfidence;
  title: string;
  detail: string;
  action: HintAction;
}

export interface HintContext {
  entry: ChainEntry;
  accounts: ClosingAccount[];
  /** Compras y gastos que nadie ha dicho de dónde salieron. */
  pendingSuggestedCOP: number;
  /** Gastos recurrentes activos. */
  templates: Array<{ concept: string; amountCOP: number }>;
  /** Cierres anteriores, del más viejo al más reciente. */
  previous: ChainEntry[];
  /** Para decir el monto en palabras sin depender del frontend. */
  formatCOP: (amount: number) => string;
}

/** Se anotó después de contar la plata, con una fecha de antes. */
export const recordedLate = (
  row: CashMovement,
  entry: { closedAt: Date },
): boolean =>
  row.origin === 'EXPENSE' &&
  !row.outsideBusiness &&
  !!row.recordedAt &&
  row.recordedAt.getTime() > entry.closedAt.getTime();

const close = (a: number, b: number) => Math.abs(a - b) <= CASH_TOLERANCE_COP;

function datesBetween(from: string, to: string) {
  const days: string[] = [];
  let cursor = new Date(`${from}T12:00:00-05:00`);
  const end = new Date(`${to}T12:00:00-05:00`);
  while (cursor <= end) {
    days.push(calendarDayCO(cursor));
    cursor = new Date(cursor.getTime() + 86_400_000);
  }
  return days;
}

/**
 * Pistas de por qué no cuadra. Son reglas sobre los datos, sin modelo: Lynko no
 * inventa. Por eso siempre dicen "puede ser": la causa la confirma el dueño.
 */
export function closingHints(ctx: HintContext): ClosingHint[] {
  const { entry, accounts, formatCOP: cop } = ctx;
  const diff = entry.differenceCOP;
  const shortage = -diff;
  const hints: ClosingHint[] = [];
  const name = (id: string) =>
    accounts.find((a) => a.id === id)?.name ?? 'Otra cuenta';
  const off = entry.lines.filter(
    (l) =>
      l.differenceCOP !== null &&
      Math.abs(l.differenceCOP) > CASH_TOLERANCE_COP,
  );

  // Una cuenta da de menos y otra de más por lo mismo: la plata está, pero se
  // anotó donde no era. Puede pasar aunque el total cuadre.
  // Entre billetes y monedas no aplica: es el mismo cajón, contado aparte.
  const isCash = (id: string) =>
    accounts.find((a) => a.id === id)?.type === 'CASH';
  for (const a of off) {
    const b = off.find(
      (o) =>
        !(isCash(o.accountId) && isCash(a.accountId)) &&
        o.accountId > a.accountId &&
        (o.differenceCOP ?? 0) * (a.differenceCOP ?? 0) < 0 &&
        close(Math.abs(o.differenceCOP ?? 0), Math.abs(a.differenceCOP ?? 0)),
    );
    if (!b) continue;
    hints.push({
      code: 'WRONG_ACCOUNT',
      confidence: 'HIGH',
      title: 'Puede ser un cobro o gasto anotado en la cuenta equivocada',
      detail: `${name(a.accountId)} da ${cop(a.differenceCOP ?? 0)} y ${name(b.accountId)} da ${cop(b.differenceCOP ?? 0)}: la plata está, pero en otra cuenta. Revisa el medio de pago de las ventas de esos días.`,
      action: 'SALES',
    });
  }

  if (Math.abs(diff) <= CASH_TOLERANCE_COP) return hints;

  const expenses = entry.rows.filter((r) => r.origin === 'EXPENSE');
  const dayOf = (row: CashMovement) => calendarDayCO(row.at);

  const skipped = entry.carried?.skippedDays ?? [];
  if (skipped.length) {
    const many = skipped.length > 1;
    hints.push({
      code: 'SKIPPED_DAYS',
      confidence: 'MEDIUM',
      title: many
        ? 'Puede venir de los días que no se cerraron'
        : 'Puede venir del día que no se cerró',
      detail: `Nadie contó la caja el ${skipped.join(', ')}. Lynko arranca con lo que tiene anotado de ${many ? 'esos días' : 'ese día'}: si ahí faltó o sobró plata, aparece en este cierre.`,
      action: 'NONE',
    });
  }

  if (diff > 0) {
    // Sobra plata: algo se anotó como salida y no salió, o entró sin anotarse.
    // Solo cuenta si al menos uno se restó de la caja: lo que pagó el dueño entra
    // y sale por igual.
    const seen = new Map<string, CashMovement>();
    for (const row of expenses) {
      const label = row.label?.trim().toLowerCase();
      const key = `${label ?? ''}|${row.amountCOP}`;
      const twin = seen.get(key);
      const all = close(row.amountCOP, diff);
      // Pagados de sitios distintos son dos compras, no una anotada dos veces.
      const fits =
        !!label &&
        row.amountCOP < diff &&
        !!twin &&
        !!twin.outsideBusiness === !!row.outsideBusiness &&
        (twin.moneyAccountId ?? null) === (row.moneyAccountId ?? null);
      if (
        twin &&
        !(twin.outsideBusiness && row.outsideBusiness) &&
        (all || fits)
      ) {
        hints.push({
          code: 'DUPLICATE_EXPENSE',
          confidence: all ? 'HIGH' : 'MEDIUM',
          title: 'Puede ser un gasto registrado dos veces',
          detail:
            `"${row.label ?? 'Gasto'}" por ${cop(row.amountCOP)} aparece el ${dayOf(twin)} y el ${dayOf(row)}` +
            (all
              ? ', y eso es justo lo que sobra.'
              : '. Si fue una sola compra, borra el que sobra.'),
          action: 'EXPENSE',
        });
        break;
      }
      seen.set(key, row);
    }
    // Se contó, y después alguien anotó un gasto con fecha anterior: si esa plata
    // hubiera salido antes de contar, no habría estado en el cajón.
    const late = expenses.filter(
      (r) => recordedLate(r, entry) && r.amountCOP <= diff,
    );
    if (late.length) {
      const total = late.reduce((s, r) => s + r.amountCOP, 0);
      const names = late
        .slice(0, 3)
        .map(
          (r) =>
            `"${r.label ?? 'Gasto'}" por ${cop(r.amountCOP)} (fecha ${dayOf(r)}, anotado el ${calendarDayCO(r.recordedAt!)})`,
        )
        .join(', ');
      hints.push({
        code: 'LATE_EXPENSE',
        confidence: close(total, diff) ? 'HIGH' : 'MEDIUM',
        title: 'Hay gastos anotados después de contar la plata',
        detail: `${names}${late.length > 3 ? ` y ${late.length - 3} más` : ''}. Si se pagó después del cierre, corrige la fecha; si lo pagó el dueño, dilo en "¿De dónde salió?".`,
        action: 'EXPENSE',
      });
    }
    if (entry.isFirst) {
      hints.push({
        code: 'STARTING_CASH',
        confidence: 'MEDIUM',
        title: 'Puede ser la plata que ya había al empezar',
        detail:
          'Es el primer cierre y Lynko arranca en $0. Lo que ya estaba en el cajón o en el banco antes de la primera venta aparece como sobrante: confírmalo con "Lo puso el dueño".',
        action: 'NONE',
      });
    }
    const match = expenses.find((r) => close(r.amountCOP, diff));
    if (match && !hints.some((h) => h.code === 'DUPLICATE_EXPENSE')) {
      hints.push({
        code: 'EXPENSE_NOT_PAID',
        confidence: 'MEDIUM',
        title: 'Puede ser un gasto anotado que no se pagó de aquí',
        detail: `"${match.label ?? 'Gasto'}" del ${dayOf(match)} es por ${cop(match.amountCOP)}, lo mismo que sobra. Quizá aún no se paga, o salió de otro bolsillo.`,
        action: 'EXPENSE',
      });
    }
    if (ctx.pendingSuggestedCOP > 0) {
      hints.push({
        code: 'PENDING_FUNDING',
        confidence: close(ctx.pendingSuggestedCOP, diff) ? 'HIGH' : 'MEDIUM',
        title: 'Puede ser plata que pusiste sin registrar',
        detail: `Hay ${cop(ctx.pendingSuggestedCOP)} en compras sin decir de dónde salió la plata. Confírmalo en Inversión y esta diferencia se ajusta sola.`,
        action: 'SUGGESTIONS',
      });
    }
    hints.push({
      code: 'UNRECORDED_INCOME',
      confidence: 'LOW',
      title: 'Puede ser una venta o un aporte sin registrar',
      detail:
        'Entró plata que Lynko no tiene anotada. Revisa ventas de esos días o aportes que no registraste.',
      action: 'SALES',
    });
  } else {
    // Falta plata: algo salió sin anotarse, o se anotó un cobro que no entró.
    const template = ctx.templates.find((t) => close(t.amountCOP, shortage));
    if (template) {
      hints.push({
        code: 'RECURRING_NOT_RECORDED',
        confidence: 'HIGH',
        title: `Puede ser "${template.concept}" sin registrar`,
        detail: `Ese gasto recurrente es por ${cop(template.amountCOP)}, lo mismo que falta.`,
        action: 'EXPENSE',
      });
    }
    const sale = entry.rows.find(
      (r) =>
        r.origin === 'SALES' &&
        r.direction === 'IN' &&
        close(r.amountCOP, shortage),
    );
    if (sale) {
      hints.push({
        code: 'PAYMENT_NOT_RECEIVED',
        confidence: 'MEDIUM',
        title: 'Puede ser un cobro que no entró',
        detail: `Hay un cobro por ${cop(sale.amountCOP)} del ${dayOf(sale)}, lo mismo que falta. Revisa si de verdad se recibió o si quedó fiado.`,
        action: 'SALES',
      });
    }
    const missing = off.filter((l) => (l.differenceCOP ?? 0) < 0);
    const types = new Set(
      missing.map((l) => accounts.find((a) => a.id === l.accountId)?.type),
    );
    if (missing.length && types.size === 1 && types.has('CASH')) {
      hints.push({
        code: 'CASH_ONLY',
        confidence: 'MEDIUM',
        title: 'Solo falta en efectivo',
        detail:
          'Suele ser una compra menor pagada del cajón, un vuelto mal dado o plata que se sacó sin anotar.',
        action: 'EXPENSE',
      });
    } else if (missing.length && !types.has('CASH')) {
      hints.push({
        code: 'BANK_ONLY',
        confidence: 'MEDIUM',
        title: 'Solo falta en banco o billetera',
        detail:
          'Revisa el extracto: suele ser una cuota de manejo, el 4x1000, una comisión o una transferencia sin anotar.',
        action: 'EXPENSE',
      });
    }
    if (entry.previousDay) {
      const start = calendarDayCO(
        new Date(
          new Date(`${entry.previousDay}T12:00:00-05:00`).getTime() +
            86_400_000,
        ),
      );
      const days = datesBetween(start, entry.day);
      const withExpense = new Set(expenses.map(dayOf));
      const empty = days.filter((d) => !withExpense.has(d)).length;
      if (days.length >= 3 && empty / days.length >= 0.5) {
        hints.push({
          code: 'DAYS_WITHOUT_EXPENSES',
          confidence: 'MEDIUM',
          title: 'Hay días sin ningún gasto anotado',
          detail: `En ${empty} de ${days.length} días no se registró ningún gasto. Puede faltar alguno.`,
          action: 'EXPENSE',
        });
      }
    }
    let streak = 0;
    let streakCOP = 0;
    for (let i = ctx.previous.length - 1; i >= 0; i -= 1) {
      if (ctx.previous[i].differenceCOP >= -CASH_TOLERANCE_COP) break;
      streak += 1;
      streakCOP += -ctx.previous[i].differenceCOP;
    }
    if (streak >= 1) {
      hints.push({
        code: 'REPEATED_SHORTAGE',
        confidence: streak >= 2 ? 'HIGH' : 'MEDIUM',
        title: `Van ${streak + 1} cierres seguidos con faltante`,
        detail: `Antes de este ya faltaron ${cop(streakCOP)}. Cuando se repite, suele ser un gasto o un retiro habitual que no se está anotando.`,
        action: 'NONE',
      });
    }
    hints.push({
      code: 'UNRECORDED_OUTFLOW',
      confidence: 'LOW',
      title: 'Puede ser plata que salió sin anotarse',
      detail:
        'Un gasto, un retiro del dueño o un préstamo a alguien. Si lo recuerdas, regístralo con su fecha y la diferencia baja sola.',
      action: 'WITHDRAWAL',
    });
  }

  const order: Record<HintConfidence, number> = { HIGH: 0, MEDIUM: 1, LOW: 2 };
  return hints.sort((a, b) => order[a.confidence] - order[b.confidence]);
}
