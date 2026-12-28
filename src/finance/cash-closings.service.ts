import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, type CashClosing } from '@prisma/client';
import { TenantContext } from '../auth/types/tenant-context.interface';
import {
  addCalendarDaysCO,
  calendarDayCO,
  calendarMonthCO,
  dayEndCO,
  formatCOP,
} from '../common/date.util';
import { PrismaService } from '../prisma/prisma.service';
import { CapitalService } from './capital.service';
import {
  CASH_SHORTAGE_CATEGORY,
  balanceFromSalesIn,
  closingHints,
  collectedByMethod,
  computeChain,
  accountsByDay,
  balancesFromZero,
  currentBalances,
  dailyBreakdown,
  monthlyHistory,
  recordedLate,
  rowAccount,
  salesInto,
  splitBase,
  type ChainEntry,
  type ClosingAccount,
  type ClosingInput,
} from './cash-closing-calc';
import {
  businessDayOf,
  closingsOfDay,
  covers,
  movementInstant,
  noonCO,
  resolveClosingInstant,
} from './closing-window';
import {
  AssignAccountDto,
  ClosingCoverageDto,
  ClosingLineDto,
  ClosingPreviewDto,
  CreateClosingDto,
  CreateMoneyAccountDto,
  CreateTransferDto,
  ResolveClosingDto,
  UpdateMoneyAccountDto,
  type ClosingResolution,
} from './dto/cash-closing.dto';
import { FinanceService } from './finance.service';

const SHORTAGE_SOURCE = 'CASH_CLOSING';
const PREVIEW_ID = '__preview__';
const SAFE_NAME = 'Caja fuerte';

const RESOLUTION_FIELDS = {
  resolution: true,
  resolvedCOP: true,
  resolutionNote: true,
} as const;

/** Qué se dijo de la diferencia de un cierre. */
const resolutionDto = (
  closing?: {
    resolution: string | null;
    resolvedCOP: number | null;
    resolutionNote: string | null;
  } | null,
) => ({
  resolution: closing?.resolution ?? null,
  resolvedCOP: closing?.resolvedCOP ?? 0,
  resolutionNote: closing?.resolutionNote ?? null,
});

/**
 * Caja real: cuentas, cierres ("a esta fecha realmente tengo X") y traslados.
 * Docs: docs/PLAN_CAJA_REAL_CIERRES_Y_CUENTAS.md
 *
 * Lynko calcula lo esperado y la persona dice lo real. Nada de aquí ajusta un
 * saldo por su cuenta: una diferencia queda a la vista hasta que alguien la explica.
 */
@Injectable()
export class CashClosingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly finance: FinanceService,
    private readonly capital: CapitalService,
  ) {}

  // ─── Cuentas ───────────────────────────────────────────────────────────────

  /** Todo negocio arranca con dos: quien no quiere más no configura nada. */
  private async accounts(ctx: TenantContext) {
    const where = { tenantId: ctx.tenantId, branchId: ctx.branchId };
    const count = await this.prisma.moneyAccount.count({ where });
    if (count === 0) {
      await this.prisma.moneyAccount.createMany({
        data: [
          {
            ...where,
            name: 'Efectivo',
            type: 'CASH',
            defaultForMethods: ['CASH'],
            sortOrder: 0,
          },
          {
            ...where,
            name: 'Banco / Transferencias',
            type: 'BANK',
            defaultForMethods: ['TRANSFER', 'CARD', 'FINANCING', 'OTHER'],
            sortOrder: 1,
          },
        ],
        skipDuplicates: true,
      });
    }
    return this.prisma.moneyAccount.findMany({
      where,
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    });
  }

  /** Un medio cae en una sola cuenta: asignarlo aquí lo quita de las demás. */
  private async claimMethods(
    ctx: TenantContext,
    accountId: string,
    methods: string[],
  ) {
    if (!methods.length) return;
    const others = await this.prisma.moneyAccount.findMany({
      where: {
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        id: { not: accountId },
        defaultForMethods: { hasSome: methods },
      },
    });
    for (const other of others) {
      await this.prisma.moneyAccount.update({
        where: { id: other.id },
        data: {
          defaultForMethods: other.defaultForMethods.filter(
            (m) => !methods.includes(m),
          ),
        },
      });
    }
  }

  async createAccount(ctx: TenantContext, dto: CreateMoneyAccountDto) {
    const existing = await this.accounts(ctx);
    const name = dto.name.trim();
    if (existing.some((a) => a.name.toLowerCase() === name.toLowerCase())) {
      throw new ConflictException(`Ya tienes una cuenta llamada "${name}"`);
    }
    const account = await this.prisma.moneyAccount.create({
      data: {
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        name,
        type: dto.type,
        defaultForMethods: dto.defaultForMethods ?? [],
        sortOrder: existing.length,
      },
    });
    await this.claimMethods(ctx, account.id, dto.defaultForMethods ?? []);
    return account;
  }

  async updateAccount(
    ctx: TenantContext,
    id: string,
    dto: UpdateMoneyAccountDto,
  ) {
    const accounts = await this.accounts(ctx);
    const account = accounts.find((a) => a.id === id);
    if (!account) throw new NotFoundException('Esa cuenta no existe');
    const name = dto.name?.trim();
    if (
      name &&
      accounts.some(
        (a) => a.id !== id && a.name.toLowerCase() === name.toLowerCase(),
      )
    ) {
      throw new ConflictException(`Ya tienes una cuenta llamada "${name}"`);
    }
    if (dto.isActive === false && account.isActive) {
      if (accounts.filter((a) => a.isActive).length === 1) {
        throw new BadRequestException('Debe quedar al menos una cuenta activa');
      }
      // Con saldo, esa plata desaparecería del siguiente cierre sin explicación.
      const { chain, rows, transfers } = await this.loadChain(ctx, accounts);
      const balance = currentBalances(
        chain[chain.length - 1] ?? null,
        rows,
        transfers,
        accounts,
      )?.balances.get(id);
      if (balance) {
        throw new BadRequestException(
          `Esa cuenta tiene ${formatCOP(balance)}: trasládalos a otra antes de desactivarla`,
        );
      }
    }
    const updated = await this.prisma.moneyAccount.update({
      where: { id },
      data: {
        name,
        type: dto.type,
        defaultForMethods: dto.defaultForMethods,
        isActive: dto.isActive,
      },
    });
    if (dto.defaultForMethods) {
      await this.claimMethods(ctx, id, dto.defaultForMethods);
    }
    return updated;
  }

  // ─── Lectura ───────────────────────────────────────────────────────────────

  private async loadChain(
    ctx: TenantContext,
    accounts: ClosingAccount[],
    closings?: ClosingInput[],
  ) {
    const vertical = await this.finance.tenantVertical(ctx);
    const tomorrow = dayEndCO(addCalendarDaysCO(calendarDayCO(new Date()), 1));
    const [rows, transferRows, inputs] = await Promise.all([
      this.finance.baseCashMovements(ctx, vertical, null, tomorrow),
      this.prisma.moneyTransfer.findMany({
        where: {
          tenantId: ctx.tenantId,
          branchId: ctx.branchId,
          deletedAt: null,
        },
        orderBy: { occurredAt: 'desc' },
      }),
      closings ?? this.finance.closingInputs(ctx),
    ]);
    return {
      rows,
      transfers: transferRows,
      chain: computeChain(inputs, rows, transferRows, accounts),
    };
  }

  /** Lo que falta decir: movimientos posteriores al corte sin cuenta. */
  private unassigned(
    chain: ChainEntry[],
    rows: Awaited<ReturnType<CashClosingsService['loadChain']>>['rows'],
    accounts: ClosingAccount[],
  ) {
    if (!chain.length) return [];
    return rows
      .filter(
        (r) =>
          !covers(chain[0], r.at) &&
          !r.outsideBusiness &&
          !rowAccount(r, accounts),
      )
      .sort((a, b) => b.at.getTime() - a.at.getTime())
      .map((r) => ({
        origin: r.origin,
        refId: r.refId ?? null,
        day: calendarDayCO(r.at),
        category: r.category,
        label: r.label ?? null,
        method: r.method ?? null,
        direction: r.direction,
        amountCOP: r.amountCOP,
      }));
  }

  private assumedByClosing(ctx: TenantContext) {
    return this.prisma.expense
      .findMany({
        where: {
          tenantId: ctx.tenantId,
          branchId: ctx.branchId,
          sourceType: SHORTAGE_SOURCE,
        },
        select: { sourceId: true, amountCOP: true },
      })
      .then(
        (rows) =>
          new Map(rows.map((r) => [r.sourceId ?? '', r.amountCOP] as const)),
      );
  }

  private entryDto(entry: ChainEntry, assumed: Map<string, number>) {
    return {
      id: entry.id,
      day: entry.day,
      previousDay: entry.previousDay,
      closedAt: entry.closedAt.toISOString(),
      previousClosedAt: entry.previousClosedAt?.toISOString() ?? null,
      kind: entry.kind,
      openingCOP: entry.openingCOP,
      isFirst: entry.isFirst,
      countedTotalCOP: entry.countedTotalCOP,
      expectedTotalCOP: entry.expectedTotalCOP,
      differenceCOP: entry.differenceCOP,
      pendingCOP: entry.pendingCOP,
      expectedAtCloseCOP: entry.expectedAtCloseCOP,
      differenceAtCloseCOP: entry.differenceAtCloseCOP,
      // Lo cobrado ese día; lo de días sin cerrar va en `carried`.
      collectedCOP: entry.collectedCOP - (entry.carried?.collectedCOP ?? 0),
      carried: entry.carried,
      unassignedNetCOP: entry.unassignedNetCOP,
      assumedCOP: assumed.get(entry.id) ?? 0,
      lines: entry.lines,
    };
  }

  /** Cuánto quedó de base en un cierre y dónde se guardó el resto. */
  private baseDto(
    closingId: string,
    baseCOP: number | null | undefined,
    transfers: Array<{
      closingId: string | null;
      toAccountId: string;
      amountCOP: number;
    }>,
  ) {
    const stored = transfers.filter((t) => t.closingId === closingId);
    return {
      baseCOP: baseCOP ?? null,
      storedCOP: stored.reduce((s, t) => s + t.amountCOP, 0),
      storeAccountId: stored[0]?.toAccountId ?? null,
    };
  }

  /**
   * Cuánto había en cada cuenta al final de cada día del rango, lo que se movió
   * ese día y los cierres que se hicieron. Para Flujo de caja.
   */
  async accountsByDay(ctx: TenantContext, from: string, to: string) {
    if (from > to) [from, to] = [to, from];
    const today = calendarDayCO(new Date());
    if (to > today) to = today;
    // Tope: un año de días, del más reciente hacia atrás.
    const days: string[] = [];
    for (
      let d = to;
      d >= from && days.length < 366;
      d = addCalendarDaysCO(d, -1)
    ) {
      days.push(d);
    }
    const accounts = await this.accounts(ctx);
    const { chain, rows, transfers } = await this.loadChain(ctx, accounts);
    // Con cuánto arrancó el rango: el saldo al cerrar el día anterior. Sin un
    // cierre antes, lo acumulado desde el inicio (como cuenta el primer cierre).
    const dayBefore = addCalendarDaysCO(days[days.length - 1] ?? from, -1);
    const [before] = accountsByDay(
      [dayBefore],
      chain,
      rows,
      transfers,
      accounts,
    );
    const fromZero = balancesFromZero(dayBefore, rows, transfers, accounts);
    return {
      firstClosingDay: chain[0]?.day ?? null,
      opening: before.accounts.map((a) => ({
        accountId: a.accountId,
        balanceCOP: a.balanceCOP ?? fromZero.get(a.accountId) ?? 0,
        /** true = no hubo cierre antes: es lo calculado, nadie lo contó. */
        calculated: a.balanceCOP === null,
      })),
      accounts: accounts.map((a) => ({
        id: a.id,
        name: a.name,
        type: a.type,
        isActive: a.isActive,
      })),
      days: accountsByDay(days, chain, rows, transfers, accounts).map((d) => ({
        ...d,
        closings: d.closings.map((c) => ({
          ...c,
          closedAt: c.closedAt.toISOString(),
        })),
      })),
    };
  }

  /** Todo lo que necesita la pestaña Caja, de una vez. */
  async overview(ctx: TenantContext) {
    const accounts = await this.accounts(ctx);
    const { chain, rows, transfers } = await this.loadChain(ctx, accounts);
    const last = chain[chain.length - 1] ?? null;
    const assumed = await this.assumedByClosing(ctx);
    const now = currentBalances(last, rows, transfers, accounts);
    const closings = await this.prisma.cashClosing.findMany({
      where: {
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        deletedAt: null,
      },
      select: {
        id: true,
        note: true,
        createdAt: true,
        baseCOP: true,
        ...RESOLUTION_FIELDS,
      },
    });
    const branch = await this.prisma.branch.findFirst({
      where: { id: ctx.branchId, tenantId: ctx.tenantId },
      select: { cashBaseCOP: true },
    });
    const meta = new Map(closings.map((c) => [c.id, c]));
    const calculatedCOP = rows.reduce(
      (s, r) => s + (r.direction === 'IN' ? r.amountCOP : -r.amountCOP),
      0,
    );
    const differenceCOP = chain.reduce((s, e) => s + e.differenceCOP, 0);
    const unexplainedCOP = chain.reduce((s, e) => s + e.pendingCOP, 0);
    const names = new Map(accounts.map((a) => [a.id, a.name]));

    return {
      today: calendarDayCO(new Date()),
      verified: chain.length > 0,
      lastClosingDay: last?.day ?? null,
      lastClosedAt: last?.closedAt.toISOString() ?? null,
      /** La base fija: se sugiere en cada cierre y ahí se puede cambiar. */
      fixedBaseCOP: branch?.cashBaseCOP ?? null,
      /** Lo que se ha movido y nadie ha cerrado todavía. */
      open: {
        openingCOP: last?.countedTotalCOP ?? 0,
        days: dailyBreakdown(
          last ? rows.filter((r) => !covers(last, r.at)) : rows,
        ),
      },
      /** Lo que dice Lynko sin contar nada. */
      calculatedCashCOP: calculatedCOP,
      /** Lo calculado + las diferencias: lo contado más lo que se movió después. */
      cashCOP: calculatedCOP + differenceCOP,
      unexplainedCOP,
      unassignedNetCOP: now?.unassignedNetCOP ?? 0,
      accounts: accounts.map((a) => ({
        id: a.id,
        name: a.name,
        type: a.type,
        defaultForMethods: a.defaultForMethods,
        isActive: a.isActive,
        balanceCOP: now?.balances.get(a.id) ?? null,
        /** De qué está hecho el saldo desde el último conteo (Flujo de caja). */
        balanceDetail: now?.details.get(a.id) ?? null,
      })),
      closings: [...chain].reverse().map((entry) => ({
        ...this.entryDto(entry, assumed),
        ...this.baseDto(entry.id, meta.get(entry.id)?.baseCOP, transfers),
        ...resolutionDto(meta.get(entry.id)),
        note: meta.get(entry.id)?.note ?? null,
        createdAt: meta.get(entry.id)?.createdAt.toISOString() ?? null,
      })),
      history: monthlyHistory(chain, assumed, calendarMonthCO()),
      unassigned: this.unassigned(chain, rows, accounts),
      transfers: transfers.slice(0, 50).map((t) => ({
        id: t.id,
        day: calendarDayCO(t.occurredAt),
        fromAccountId: t.fromAccountId,
        fromName: names.get(t.fromAccountId) ?? '',
        toAccountId: t.toAccountId,
        toName: names.get(t.toAccountId) ?? '',
        amountCOP: t.amountCOP,
        note: t.note,
        closingId: t.closingId,
      })),
    };
  }

  /** Gastos, aportes, retiros y devoluciones de un cierre, uno por uno. */
  private movements(entry: ChainEntry, accounts: ClosingAccount[]) {
    return entry.ownRows
      .filter((r) => r.category !== 'SALES')
      .sort((a, b) => b.at.getTime() - a.at.getTime())
      .slice(0, 300)
      .map((r) => ({
        origin: r.origin,
        refId: r.refId ?? null,
        accountId: r.outsideBusiness ? null : rowAccount(r, accounts),
        /** Lo pagó el dueño: no salió de la caja. */
        outsideBusiness: r.outsideBusiness === true,
        fundsExpense: r.fundsExpense === true,
        /** Cuándo se anotó, si fue después de contar la plata. */
        recordedLateOn: recordedLate(r, entry)
          ? calendarDayCO(r.recordedAt!)
          : null,
        day: calendarDayCO(r.at),
        category: r.category,
        label: r.label ?? null,
        direction: r.direction,
        amountCOP: r.amountCOP,
      }));
  }

  /** Las causas probables y de qué se compone lo esperado de un cierre. */
  private async explain(
    ctx: TenantContext,
    chain: ChainEntry[],
    entry: ChainEntry,
    accounts: ClosingAccount[],
  ) {
    const [summary, templates] = await Promise.all([
      this.capital.summary(ctx),
      this.prisma.expenseTemplate.findMany({
        where: {
          tenantId: ctx.tenantId,
          branchId: ctx.branchId,
          deletedAt: null,
          isActive: true,
        },
        select: { concept: true, amountCOP: true },
      }),
    ]);
    const composition = new Map<
      string,
      { category: string; direction: string; amountCOP: number; count: number }
    >();
    for (const row of entry.ownRows) {
      const key = `${row.direction}|${row.category}`;
      const item = composition.get(key) ?? {
        category: row.category,
        direction: row.direction,
        amountCOP: 0,
        count: 0,
      };
      item.amountCOP += row.amountCOP;
      item.count += 1;
      composition.set(key, item);
    }
    return {
      hints: closingHints({
        entry,
        accounts,
        pendingSuggestedCOP: summary.invested.pendingSuggestedCOP,
        templates,
        previous: chain.slice(0, chain.indexOf(entry)),
        formatCOP,
      }),
      composition: [...composition.values()].sort(
        (a, b) => b.amountCOP - a.amountCOP,
      ),
      collectedByMethod: collectedByMethod(entry.ownRows),
      days: dailyBreakdown(entry.ownRows, entry.day),
      movements: this.movements(entry, accounts),
    };
  }

  // ─── Cierres ───────────────────────────────────────────────────────────────

  /** Qué día es y a qué hora se contó. Sin nada: ahora mismo. */
  private resolveCut(dto: ClosingPreviewDto) {
    const now = new Date();
    const day = dto.day ?? businessDayOf(now);
    if (day > calendarDayCO(now)) {
      throw new BadRequestException(
        'No se puede cerrar un día que no ha llegado',
      );
    }
    const closedAt = dto.closedAt
      ? new Date(dto.closedAt)
      : resolveClosingInstant(day, dto.time, now);
    if (calendarDayCO(closedAt) !== day && businessDayOf(closedAt) !== day) {
      throw new BadRequestException('La hora no corresponde a ese día');
    }
    // Un minuto de margen: la hora se escribe sin segundos.
    if (closedAt.getTime() > now.getTime() + 60_000) {
      throw new BadRequestException('Esa hora todavía no ha llegado');
    }
    return { day, closedAt };
  }

  /** Se cuentan TODAS las cuentas activas: si no, la diferencia no dice nada. */
  private assertLines(accounts: ClosingAccount[], lines: ClosingLineDto[]) {
    const ids = new Set(lines.map((l) => l.accountId));
    if (ids.size !== lines.length) {
      throw new BadRequestException('Una cuenta aparece dos veces');
    }
    for (const line of lines) {
      if (!accounts.some((a) => a.id === line.accountId)) {
        throw new BadRequestException('Esa cuenta no existe');
      }
    }
  }

  /** Arma el cierre sin guardarlo, entre los que ya existen. */
  private async simulate(ctx: TenantContext, dto: ClosingPreviewDto) {
    const { lines } = dto;
    const accounts = await this.accounts(ctx);
    this.assertLines(accounts, lines);
    const missing = accounts.filter(
      (a) => a.isActive && !lines.some((l) => l.accountId === a.id),
    );
    if (missing.length) {
      throw new BadRequestException(
        `Falta escribir cuánto hay en: ${missing.map((a) => a.name).join(', ')}`,
      );
    }
    const existing = await this.finance.closingInputs(ctx);
    let replaced: ClosingInput | undefined;
    let cut: { day: string; closedAt: Date };
    if (dto.correctsId) {
      replaced = existing.find((c) => c.id === dto.correctsId);
      if (!replaced) throw new NotFoundException('Ese cierre no existe');
      // Corregir es volver a escribir lo contado: el corte no se mueve.
      cut = { day: replaced.day, closedAt: replaced.closedAt! };
    } else {
      cut = this.resolveCut(dto);
      // Una app sin actualizar no manda `kind`: para ella hay un cierre por día.
      if (!dto.kind) {
        replaced = existing
          .filter((c) => c.day === cut.day)
          .sort((a, b) => b.closedAt!.getTime() - a.closedAt!.getTime())[0];
      }
    }
    const others = existing.filter((c) => c.id !== replaced?.id);
    const kind = dto.kind ?? replaced?.kind ?? 'DAY';
    this.assertOrder(others, cut);
    const inputs: ClosingInput[] = [
      ...others,
      {
        id: PREVIEW_ID,
        ...cut,
        kind,
        expectedTotalCOP: 0,
        lines: lines.map((l) => ({
          accountId: l.accountId,
          countedCOP: l.countedCOP,
          expectedSnapshotCOP: null,
        })),
      },
    ];
    const loaded = await this.loadChain(ctx, accounts, inputs);
    let { chain } = loaded;
    let entry = chain.find((e) => e.id === PREVIEW_ID)!;
    // Banco con "lo que entró ese día": se vuelve saldo y se calcula otra vez.
    if (lines.some((l) => l.salesInCOP !== undefined)) {
      const preview = inputs[inputs.length - 1];
      preview.lines = preview.lines.map((line) => {
        const salesIn = lines.find(
          (l) => l.accountId === line.accountId,
        )?.salesInCOP;
        if (salesIn === undefined) return line;
        const balance = balanceFromSalesIn(
          entry,
          line.accountId,
          salesIn,
          accounts,
        );
        if (balance === null) {
          throw new BadRequestException(
            'En el primer cierre escribe el saldo del banco, no solo lo que entró hoy',
          );
        }
        return { ...line, countedCOP: balance };
      });
      chain = computeChain(inputs, loaded.rows, loaded.transfers, accounts);
      entry = chain.find((e) => e.id === PREVIEW_ID)!;
    }
    return { accounts, chain, entry, replaced };
  }

  /** Los cierres van uno detrás del otro: ni a la misma hora ni cruzados. */
  private assertOrder(
    others: ClosingInput[],
    cut: { day: string; closedAt: Date },
  ) {
    const at = cut.closedAt.getTime();
    for (const other of others) {
      const otherAt = other.closedAt!.getTime();
      if (otherAt === at) {
        throw new ConflictException(
          'Ya hay un cierre a esa misma hora: corrígelo o escribe otra hora',
        );
      }
      if (otherAt < at ? other.day > cut.day : other.day < cut.day) {
        throw new BadRequestException(
          `Ese cierre se cruza con el del ${other.day}: revisa el día y la hora`,
        );
      }
    }
  }

  /**
   * Antes de contar: desde cuándo cubre, qué días quedaron sin cerrar en medio
   * y con cuánto arranca cada cuenta. Trae también los totales del periodo, para
   * consultarlos sin salir del cierre; la pantalla los muestra solo si se piden.
   */
  async coverage(ctx: TenantContext, dto: ClosingCoverageDto) {
    const accounts = await this.accounts(ctx);
    const { entry, chain } = await this.simulate(ctx, {
      ...dto,
      kind: dto.kind ?? 'DAY',
      lines: accounts.map((a) => ({ accountId: a.id, countedCOP: 0 })),
    });
    const previous = chain[chain.indexOf(entry) - 1];
    return {
      day: entry.day,
      previousClosedAt: entry.previousClosedAt?.toISOString() ?? null,
      carried: entry.carried,
      opening: accounts.map((a) => ({
        accountId: a.id,
        openingCOP: previous
          ? (previous.lines.find((l) => l.accountId === a.id)?.countedCOP ??
              0) +
            (entry.carried?.lines.find((l) => l.accountId === a.id)?.netCOP ??
              0)
          : null,
        expectedCOP:
          entry.lines.find((l) => l.accountId === a.id)?.expectedCOP ?? null,
        salesInCOP: salesInto(entry, a.id, accounts),
      })),
      collectedByMethod: collectedByMethod(entry.ownRows),
      movements: this.movements(entry, accounts),
    };
  }

  /** "Revisar": muestra si cuadra y qué pudo pasar, sin guardar nada. */
  async preview(ctx: TenantContext, dto: ClosingPreviewDto) {
    const { accounts, chain, entry, replaced } = await this.simulate(ctx, dto);
    return {
      ...this.entryDto(entry, new Map()),
      replacesExisting: !!replaced,
      ...(await this.explain(ctx, chain, entry, accounts)),
    };
  }

  async create(ctx: TenantContext, dto: CreateClosingDto) {
    const { accounts, entry, replaced } = await this.simulate(ctx, dto);
    if (replaced && !dto.correctsId && !dto.replace) {
      throw new ConflictException(`Ya hay un cierre del ${entry.day}`);
    }
    const stash = this.planBase(dto, accounts);
    const created = await this.prisma.$transaction(async (tx) => {
      let old: CashClosing | null = null;
      if (replaced) {
        await tx.moneyTransfer.updateMany({
          where: { tenantId: ctx.tenantId, closingId: replaced.id },
          data: { deletedAt: new Date() },
        });
        old = await tx.cashClosing.update({
          where: { id: replaced.id },
          data: { deletedAt: new Date() },
        });
        // El faltante asumido queda colgado del cierre nuevo.
      }
      const closing = await tx.cashClosing.create({
        data: {
          tenantId: ctx.tenantId,
          branchId: ctx.branchId,
          day: entry.day,
          closedAt: entry.closedAt,
          kind: entry.kind,
          expectedTotalCOP: entry.expectedTotalCOP,
          countedTotalCOP: entry.countedTotalCOP,
          baseCOP: dto.baseCOP ?? null,
          note: dto.note?.trim() || null,
          userId: ctx.userId,
          lines: {
            create: entry.lines.map((l) => ({
              accountId: l.accountId,
              countedCOP: l.countedCOP,
              expectedSnapshotCOP: l.expectedCOP,
            })),
          },
        },
      });
      if (replaced) {
        await tx.expense.updateMany({
          where: {
            tenantId: ctx.tenantId,
            sourceType: SHORTAGE_SOURCE,
            sourceId: replaced.id,
          },
          data: { sourceId: closing.id },
        });
        await tx.capitalMovement.updateMany({
          where: { tenantId: ctx.tenantId, closingId: replaced.id },
          data: { closingId: closing.id },
        });
        // Un sobrante confirmado era de lo contado antes: se vuelve a confirmar.
        if (old?.resolution && old.resolution !== 'SURPLUS') {
          await tx.cashClosing.update({
            where: { id: closing.id },
            data: {
              resolution: old.resolution,
              resolvedCOP: old.resolvedCOP,
              resolutionNote: old.resolutionNote,
              resolvedAt: old.resolvedAt,
              resolvedById: old.resolvedById,
            },
          });
        }
      }
      if (stash.length) {
        const toAccountId =
          dto.storeAccountId ?? (await this.safeAccount(tx, ctx, accounts));
        await tx.moneyTransfer.createMany({
          data: stash.map((move) => ({
            tenantId: ctx.tenantId,
            branchId: ctx.branchId,
            fromAccountId: move.accountId,
            toAccountId,
            amountCOP: move.amountCOP,
            // Se guarda después de contar: lo contado no cambia.
            occurredAt: new Date(entry.closedAt.getTime() + 1000),
            note: 'Guardado al cerrar caja',
            closingId: closing.id,
            userId: ctx.userId,
          })),
        });
      }
      if (dto.keepBase && dto.baseCOP !== undefined) {
        await tx.branch.updateMany({
          where: { id: ctx.branchId, tenantId: ctx.tenantId },
          data: { cashBaseCOP: dto.baseCOP },
        });
      }
      return closing;
    });
    return this.detail(ctx, created.id);
  }

  /** Qué se saca del cajón para dejar solo la base. */
  private planBase(
    dto: CreateClosingDto,
    accounts: Array<ClosingAccount & { isActive: boolean }>,
  ) {
    if (dto.baseCOP === undefined) return [];
    const { cashCOP, moves } = splitBase(dto.lines, accounts, dto.baseCOP);
    if (dto.baseCOP > cashCOP) {
      throw new BadRequestException(
        `La base no puede ser mayor que el efectivo contado (${formatCOP(cashCOP)})`,
      );
    }
    const kept = dto.lines.filter((l) => l.keepCOP !== undefined);
    if (kept.some((l) => l.keepCOP! > Math.max(0, l.countedCOP))) {
      throw new BadRequestException(
        'No puedes dejar de base más de lo que contaste',
      );
    }
    if (
      kept.length > 0 &&
      kept.reduce((s, l) => s + l.keepCOP!, 0) !== dto.baseCOP
    ) {
      throw new BadRequestException('La base no suma lo que dejas en el cajón');
    }
    if (dto.storeAccountId) {
      const target = accounts.find((a) => a.id === dto.storeAccountId);
      if (!target?.isActive) {
        throw new BadRequestException('Esa cuenta no existe');
      }
      if (target.type === 'CASH') {
        throw new BadRequestException(
          'Guarda el resto fuera del cajón: en la caja fuerte o en el banco',
        );
      }
    }
    return moves;
  }

  /** La caja fuerte, creada la primera vez que se guarda algo en ella. */
  private async safeAccount(
    tx: Prisma.TransactionClient,
    ctx: TenantContext,
    accounts: Array<{ id: string; name: string; isActive: boolean }>,
  ) {
    const existing = accounts.find(
      (a) => a.name.toLowerCase() === SAFE_NAME.toLowerCase(),
    );
    if (existing) {
      // Con ese nombre siempre es "lo guardado", aunque la hayan desactivado.
      await tx.moneyAccount.update({
        where: { id: existing.id },
        data: { isActive: true, type: 'OTHER' },
      });
      return existing.id;
    }
    const created = await tx.moneyAccount.create({
      data: {
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        name: SAFE_NAME,
        type: 'OTHER',
        sortOrder: accounts.length,
      },
    });
    return created.id;
  }

  async detail(ctx: TenantContext, id: string) {
    const accounts = await this.accounts(ctx);
    const { chain, transfers } = await this.loadChain(ctx, accounts);
    const entry = chain.find((e) => e.id === id);
    if (!entry) throw new NotFoundException('Ese cierre no existe');
    const assumed = await this.assumedByClosing(ctx);
    const saved = await this.prisma.cashClosing.findUnique({
      where: { id },
      select: { baseCOP: true, ...RESOLUTION_FIELDS },
    });
    return {
      ...this.entryDto(entry, assumed),
      ...this.baseDto(id, saved?.baseCOP, transfers),
      ...resolutionDto(saved),
      ...(await this.explain(ctx, chain, entry, accounts)),
    };
  }

  /** Soft-delete. Los cierres vecinos se recalculan solos. */
  async remove(ctx: TenantContext, id: string) {
    const closing = await this.prisma.cashClosing.findFirst({
      where: {
        id,
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        deletedAt: null,
      },
    });
    if (!closing) throw new NotFoundException('Ese cierre no existe');
    await this.prisma.$transaction([
      this.prisma.cashClosing.update({
        where: { id },
        data: { deletedAt: new Date() },
      }),
      // Lo que se guardó al cerrar vuelve a estar en el cajón.
      this.prisma.moneyTransfer.updateMany({
        where: { tenantId: ctx.tenantId, closingId: id },
        data: { deletedAt: new Date() },
      }),
      ...this.dropResolution(ctx, id),
    ]);
    return { ok: true };
  }

  /**
   * "Nunca apareció": el faltante pasa a ser un gasto y baja la ganancia. Con eso
   * la diferencia queda en cero, pero el histórico lo sigue contando como pérdida.
   */
  async assumeShortage(ctx: TenantContext, id: string, note?: string) {
    const accounts = await this.accounts(ctx);
    const { chain } = await this.loadChain(ctx, accounts);
    const entry = chain.find((e) => e.id === id);
    if (!entry) throw new NotFoundException('Ese cierre no existe');
    if (entry.differenceCOP >= 0) {
      throw new BadRequestException('Ese cierre no tiene faltante por asumir');
    }
    // Por origen y no por id: si el cierre se reemplazó, el gasto ya viene del
    // cierre anterior y hay que sumarle, no crear otro.
    const already = await this.prisma.expense.findFirst({
      where: {
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        sourceType: SHORTAGE_SOURCE,
        sourceId: id,
      },
      select: { id: true, amountCOP: true },
    });
    const expenseId = already?.id ?? `cashshort_${id}`;
    const amountCOP = (already?.amountCOP ?? 0) - entry.differenceCOP;
    const data = {
      tenantId: ctx.tenantId,
      branchId: ctx.branchId,
      category: CASH_SHORTAGE_CATEGORY,
      concept: `Faltante de caja del ${entry.day}`,
      amountCOP,
      incurredAt: this.insideClosing(entry),
      note: note ?? null,
      sourceType: SHORTAGE_SOURCE,
      sourceId: id,
      // Esa plata no salió de una cuenta: desapareció. Cuenta en el total, y no
      // debe pedir que alguien diga de cuál salió.
      paidOutsideBusiness: true,
    };
    await this.prisma.$transaction([
      this.prisma.expense.upsert({
        where: { id: expenseId },
        create: { id: expenseId, ...data },
        update: data,
      }),
      this.prisma.cashClosing.update({
        where: { id },
        data: this.resolutionData(ctx, 'LOST', entry.differenceCOP, note),
      }),
    ]);
    return this.detail(ctx, id);
  }

  /**
   * Un instante que cae dentro del cierre. Con su hora: si ese día hubo varias
   * jornadas, es de esta y no de la primera. Sin pasarse de su día, salvo que la
   * jornada sea de madrugada.
   */
  private insideClosing(entry: ChainEntry) {
    const dayEnd = dayEndCO(entry.day);
    return entry.closedAt > dayEnd &&
      (!entry.previousClosedAt || entry.previousClosedAt < dayEnd)
      ? dayEnd
      : entry.closedAt;
  }

  private resolutionData(
    ctx: TenantContext,
    resolution: ClosingResolution,
    resolvedCOP: number,
    note?: string,
  ) {
    return {
      resolution,
      resolvedCOP,
      resolutionNote: note ?? null,
      resolvedAt: new Date(),
      resolvedById: ctx.userId,
    };
  }

  /**
   * Decir qué era la diferencia, para que el cierre deje de estar pendiente:
   * - OWNER: la puso (aporte) o la sacó (retiro) el dueño. Queda en Inversión.
   * - LOST: nunca apareció, es un gasto.
   * - SURPLUS: sobró y no se sabe por qué. No crea ningún movimiento ni ganancia.
   */
  async resolve(ctx: TenantContext, id: string, dto: ResolveClosingDto) {
    const note = dto.note?.trim() || undefined;
    if (dto.resolution === 'LOST') return this.assumeShortage(ctx, id, note);
    const accounts = await this.accounts(ctx);
    const { chain } = await this.loadChain(ctx, accounts);
    const entry = chain.find((e) => e.id === id);
    if (!entry) throw new NotFoundException('Ese cierre no existe');
    const amount = entry.differenceCOP;
    if (entry.pendingCOP === 0) {
      throw new BadRequestException('Ese cierre no tiene nada por confirmar');
    }
    const resolved = this.resolutionData(ctx, dto.resolution, amount, note);
    if (dto.resolution === 'SURPLUS') {
      if (amount < 0) {
        throw new BadRequestException('En ese cierre falta plata, no sobra');
      }
      await this.prisma.cashClosing.update({ where: { id }, data: resolved });
      return this.detail(ctx, id);
    }
    // Si toda la diferencia está en una cuenta, es de esa. Si no, cuenta solo en
    // el total: repartirla sería adivinar.
    const off = entry.lines.filter((l) => l.differenceCOP !== 0);
    const moneyAccountId =
      off.length === 1 && off[0].differenceCOP === amount
        ? off[0].accountId
        : null;
    await this.prisma.$transaction([
      this.prisma.capitalMovement.create({
        data: {
          tenantId: ctx.tenantId,
          branchId: ctx.branchId,
          userId: ctx.userId,
          kind: amount > 0 ? 'CONTRIBUTION' : 'OWNER_WITHDRAWAL',
          amountCOP: Math.abs(amount),
          occurredAt: this.insideClosing(entry),
          closingId: id,
          note:
            note ??
            `${amount > 0 ? 'Sobrante' : 'Faltante'} del cierre del ${entry.day}`,
          moneyAccountId,
          paidOutsideBusiness: moneyAccountId ? null : true,
        },
      }),
      this.prisma.cashClosing.update({ where: { id }, data: resolved }),
    ]);
    return this.detail(ctx, id);
  }

  /** Se confirmó por error: la diferencia vuelve a quedar sin explicar. */
  async unresolve(ctx: TenantContext, id: string) {
    const closing = await this.prisma.cashClosing.findFirst({
      where: {
        id,
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        deletedAt: null,
      },
      select: { id: true },
    });
    if (!closing) throw new NotFoundException('Ese cierre no existe');
    await this.prisma.$transaction([
      ...this.dropResolution(ctx, id),
      this.prisma.cashClosing.update({
        where: { id },
        data: {
          resolution: null,
          resolvedCOP: null,
          resolutionNote: null,
          resolvedAt: null,
          resolvedById: null,
        },
      }),
    ]);
    return this.detail(ctx, id);
  }

  /** Lo que solo existe porque alguien confirmó la diferencia de ese cierre. */
  private dropResolution(ctx: TenantContext, id: string) {
    const own = { tenantId: ctx.tenantId, branchId: ctx.branchId };
    return [
      this.prisma.expense.deleteMany({
        where: { ...own, sourceType: SHORTAGE_SOURCE, sourceId: id },
      }),
      this.prisma.capitalMovement.updateMany({
        where: { ...own, closingId: id, deletedAt: null },
        data: { deletedAt: new Date() },
      }),
    ];
  }

  /** Decir de qué cuenta salió algo que se quedó sin cuenta. */
  async assign(ctx: TenantContext, dto: AssignAccountDto) {
    const scope = { tenantId: ctx.tenantId, branchId: ctx.branchId };
    const account = await this.prisma.moneyAccount.findFirst({
      where: { id: dto.moneyAccountId, ...scope },
      select: { id: true },
    });
    if (!account) throw new BadRequestException('Esa cuenta no existe');
    const data = {
      moneyAccountId: dto.moneyAccountId,
      paidOutsideBusiness: null,
    };
    const { count } =
      dto.origin === 'EXPENSE'
        ? await this.prisma.expense.updateMany({
            where: { id: dto.refId, ...scope },
            data,
          })
        : await this.prisma.capitalMovement.updateMany({
            where: { id: dto.refId, deletedAt: null, ...scope },
            data,
          });
    if (!count) throw new NotFoundException('Ese movimiento no existe');
    return { ok: true };
  }

  // ─── Traslados ─────────────────────────────────────────────────────────────

  async createTransfer(ctx: TenantContext, dto: CreateTransferDto) {
    if (dto.fromAccountId === dto.toAccountId) {
      throw new BadRequestException('Elige dos cuentas distintas');
    }
    const found = await this.prisma.moneyAccount.count({
      where: {
        id: { in: [dto.fromAccountId, dto.toAccountId] },
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
      },
    });
    if (found !== 2) throw new BadRequestException('Esa cuenta no existe');
    const day = noonCO(dto.occurredOn);
    const occurredAt = movementInstant(day, {
      closings: await closingsOfDay(this.prisma, ctx, day),
      beforeClosing: dto.beforeClosing,
      now: new Date(),
    });
    return this.prisma.moneyTransfer.create({
      data: {
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        fromAccountId: dto.fromAccountId,
        toAccountId: dto.toAccountId,
        amountCOP: dto.amountCOP,
        occurredAt,
        note: dto.note?.trim() || null,
        userId: ctx.userId,
      },
    });
  }

  async removeTransfer(ctx: TenantContext, id: string) {
    const { count } = await this.prisma.moneyTransfer.updateMany({
      where: {
        id,
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        deletedAt: null,
        // El de una base se deshace corrigiendo o borrando su cierre.
        closingId: null,
      },
      data: { deletedAt: new Date() },
    });
    if (!count) throw new NotFoundException('Ese traslado no existe');
    return { ok: true };
  }
}
