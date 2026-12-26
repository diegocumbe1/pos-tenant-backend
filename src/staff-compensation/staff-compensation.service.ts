import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { LedgerEntryType, Prisma, StaffLedgerEntry } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { addCalendarDaysCO, calendarDayCO } from '../common/date.util';
import {
  duePerPayDay,
  expectedPerPayDay,
  monthLedger,
  payDaysInMonth,
  payDaysOf,
  unpaidOccurrences,
} from './payroll-schedule';
import { TenantContext } from '../auth/types/tenant-context.interface';
import { UpsertCompensationDto } from './dto/compensation.dto';
import { COMPLETED_STATUS_VARIANTS } from '../barber/shared/appointment-status';
import { UpsertRoleTemplateDto } from './dto/role-template.dto';
import {
  CreateLedgerEntryDto,
  LedgerQueryDto,
  UpdateLedgerEntryDto,
} from './dto/ledger.dto';
import {
  closingsOfDay,
  editedInstant,
  movementInstant,
} from '../finance/closing-window';
import {
  dropOwnerPaidFunding,
  syncOwnerPaidExpense,
} from '../finance/owner-paid-expense';

/** Movimientos de nómina que son salida de caja y por eso gasto. */
const EXPENSE_TYPES: LedgerEntryType[] = ['PAYMENT', 'ADVANCE'];
/** Movimientos que son salida de plata (llevan medio de pago). */
const DISBURSING_TYPES: LedgerEntryType[] = ['PAYMENT', 'ADVANCE', 'LOAN'];
const payrollExpenseId = (entryId: string) => `payexp_${entryId}`;

/** 'YYYY-MM-DD' se ancla al mediodía Colombia para no correr de día. */
function ledgerDate(value: string): Date {
  return /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? new Date(`${value}T12:00:00-05:00`)
    : new Date(value);
}

@Injectable()
export class StaffCompensationService {
  constructor(private readonly prisma: PrismaService) {}

  // ── Perfiles de compensación ────────────────────────────────────────────────
  getProfiles(ctx: TenantContext) {
    return this.prisma.staffCompensation.findMany({
      where: { tenantId: ctx.tenantId },
      orderBy: { updatedAt: 'desc' },
    });
  }

  async getProfile(ctx: TenantContext, staffId: string) {
    const profile = await this.prisma.staffCompensation.findUnique({
      where: { tenantId_staffId: { tenantId: ctx.tenantId, staffId } },
    });
    if (!profile) throw new NotFoundException('Compensation profile not found');
    return profile;
  }

  upsertProfile(
    ctx: TenantContext,
    staffId: string,
    dto: UpsertCompensationDto,
  ) {
    const data = {
      source: dto.source,
      branchId: dto.branchId ?? ctx.branchId ?? null,
      contractType: dto.contractType,
      payFrequency: dto.payFrequency,
      baseAmount: dto.baseAmount,
      defaultBonuses: dto.defaultBonuses ?? null,
      hourlyRate: dto.hourlyRate ?? null,
      expectedHoursPerPeriod: dto.expectedHoursPerPeriod ?? null,
      commissionPercent: dto.commissionPercent ?? null,
      notes: dto.notes ?? null,
      // Sin mandarlos no se tocan: un cliente viejo no borra el calendario.
      ...(dto.payDays !== undefined ? { payDays: dto.payDays } : {}),
      ...(dto.payStartDate !== undefined
        ? { payStartDate: dto.payStartDate }
        : {}),
    };
    return this.prisma.staffCompensation.upsert({
      where: { tenantId_staffId: { tenantId: ctx.tenantId, staffId } },
      create: { tenantId: ctx.tenantId, staffId, ...data },
      update: data,
    });
  }

  /**
   * Nómina por pagar: las fechas de pago de cada contrato (quincenal, mensual)
   * que aún no tienen su pago, vencidas, de la semana o del próximo mes. Es lo
   * que "Por pagar" de Finanzas suma a los gastos recurrentes.
   *
   * No crea nada: se calcula al consultar. Pagar una fecha es registrar el pago
   * de nómina de siempre (que escribe su gasto), y con eso la fecha sale sola.
   * Comisionistas: la fecha aparece con monto desconocido (`amountCOP: null`).
   */
  async getPayrollDue(ctx: TenantContext) {
    const today = calendarDayCO(new Date());
    const to = addCalendarDaysCO(today, 31);
    // Atrás solo 62 días: lo más viejo no es un pendiente, es un dato por revisar.
    const lookback = addCalendarDaysCO(today, -62);

    const profiles = await this.prisma.staffCompensation.findMany({
      where: {
        tenantId: ctx.tenantId,
        ...(ctx.branchId
          ? { OR: [{ branchId: ctx.branchId }, { branchId: null }] }
          : {}),
        payFrequency: { in: ['MONTHLY', 'BIWEEKLY'] },
      },
    });
    if (profiles.length === 0) return [];

    const [users, specialists, payments] = await Promise.all([
      this.prisma.user.findMany({
        where: {
          id: {
            in: profiles
              .filter((p) => p.source === 'tenant_user')
              .map((p) => p.staffId),
          },
        },
        select: { id: true, name: true },
      }),
      this.prisma.barberStaff.findMany({
        where: {
          id: {
            in: profiles
              .filter((p) => p.source === 'specialist')
              .map((p) => p.staffId),
          },
        },
        select: { id: true, name: true },
      }),
      this.prisma.staffLedgerEntry.findMany({
        where: {
          tenantId: ctx.tenantId,
          staffId: { in: profiles.map((p) => p.staffId) },
          period: { gte: lookback.slice(0, 7) },
        },
        select: {
          staffId: true,
          period: true,
          staffName: true,
          type: true,
          amount: true,
          date: true,
        },
      }),
    ]);
    const names = new Map<string, string>([
      ...users.map((u) => [u.id, u.name] as [string, string]),
      ...specialists.map((s) => [s.id, s.name] as [string, string]),
      ...payments.map((x) => [x.staffId, x.staffName] as [string, string]),
    ]);

    const rows = profiles.flatMap((profile) => {
      const startDay = profile.payStartDate ?? calendarDayCO(profile.createdAt);
      const schedule = {
        payFrequency: profile.payFrequency,
        payDays: payDaysOf(profile.payFrequency, profile.payDays),
        startDay,
      };
      const amount = expectedPerPayDay(profile);
      // Solo un fijo o por horas dice de antemano cuánto suma el mes entero.
      const monthKnown = profile.contractType !== 'COMMISSION';
      const own = payments.filter((x) => x.staffId === profile.staffId);
      const perPeriod = new Map<string, number>();
      const amounts = new Map<string, number | null>();
      for (const period of new Set(own.map((x) => x.period))) {
        const month = duePerPayDay(
          monthLedger(own.filter((x) => x.period === period)),
          payDaysInMonth(schedule, period).length,
          amount,
          monthKnown,
        );
        perPeriod.set(period, month.covered);
        amounts.set(period, month.amount);
      }
      return unpaidOccurrences(schedule, lookback, to, perPeriod).map(
        (occurrence) => ({
          staffId: profile.staffId,
          staffName: names.get(profile.staffId) ?? 'Sin nombre',
          source: profile.source,
          occurrence,
          period: occurrence.slice(0, 7),
          frequency: profile.payFrequency,
          amountCOP: amounts.has(occurrence.slice(0, 7))
            ? amounts.get(occurrence.slice(0, 7))!
            : amount,
          status:
            occurrence < today
              ? ('OVERDUE' as const)
              : occurrence <= addCalendarDaysCO(today, 7)
                ? ('DUE_SOON' as const)
                : ('UPCOMING' as const),
        }),
      );
    });
    return rows.sort((a, b) => a.occurrence.localeCompare(b.occurrence));
  }

  // ── Plantillas por rol ──────────────────────────────────────────────────────
  getRoleTemplates(ctx: TenantContext) {
    return this.prisma.roleCompensationTemplate.findMany({
      where: { tenantId: ctx.tenantId },
    });
  }

  upsertRoleTemplate(
    ctx: TenantContext,
    role: string,
    dto: UpsertRoleTemplateDto,
  ) {
    const data = {
      contractType: dto.contractType,
      payFrequency: dto.payFrequency,
      baseAmount: dto.baseAmount,
      defaultBonuses: dto.defaultBonuses ?? null,
      hourlyRate: dto.hourlyRate ?? null,
      expectedHoursPerPeriod: dto.expectedHoursPerPeriod ?? null,
      commissionPercent: dto.commissionPercent ?? null,
    };
    return this.prisma.roleCompensationTemplate.upsert({
      where: { tenantId_role: { tenantId: ctx.tenantId, role } },
      create: { tenantId: ctx.tenantId, role, ...data },
      update: data,
    });
  }

  // ── Ledger ──────────────────────────────────────────────────────────────────
  async getLedger(ctx: TenantContext, query: LedgerQueryDto) {
    const entries = await this.prisma.staffLedgerEntry.findMany({
      where: {
        tenantId: ctx.tenantId,
        ...(query.staffId ? { staffId: query.staffId } : {}),
        ...(query.period ? { period: query.period } : {}),
      },
      orderBy: { date: 'desc' },
    });
    // De qué cuenta salió vive en el gasto ligado: se devuelve con el movimiento.
    const expenses = await this.prisma.expense.findMany({
      where: {
        tenantId: ctx.tenantId,
        id: { in: entries.map((e) => payrollExpenseId(e.id)) },
      },
      select: { id: true, moneyAccountId: true, paidOutsideBusiness: true },
    });
    const byId = new Map(expenses.map((e) => [e.id, e]));
    return entries.map((e) => {
      const expense = byId.get(payrollExpenseId(e.id));
      return {
        ...e,
        moneyAccountId: expense?.moneyAccountId ?? null,
        paidOutsideBusiness: expense?.paidOutsideBusiness === true,
      };
    });
  }

  addLedgerEntry(ctx: TenantContext, dto: CreateLedgerEntryDto) {
    const isSettlement = dto.type === 'SETTLEMENT';
    if (!isSettlement && dto.amount < 1) {
      throw new BadRequestException('Escribe el valor');
    }
    if (isSettlement && (dto.note?.trim().length ?? 0) < 3) {
      throw new BadRequestException('Escribe por qué cambió el total');
    }
    if (dto.date && dto.date > calendarDayCO(new Date())) {
      throw new BadRequestException('La fecha del pago no puede ser futura');
    }
    return this.prisma.$transaction(async (tx) => {
      const settlement = isSettlement
        ? { amount: dto.amount, note: dto.note! }
        : dto.settlement;
      if (settlement) {
        // Un solo total por persona y mes: el nuevo reemplaza al anterior.
        await tx.staffLedgerEntry.deleteMany({
          where: {
            tenantId: ctx.tenantId,
            staffId: dto.staffId,
            period: dto.period,
            type: 'SETTLEMENT',
          },
        });
        const settled = await tx.staffLedgerEntry.create({
          data: {
            tenantId: ctx.tenantId,
            branchId: dto.branchId ?? ctx.branchId ?? null,
            staffId: dto.staffId,
            staffName: dto.staffName,
            type: 'SETTLEMENT',
            amount: settlement.amount,
            period: dto.period,
            note: settlement.note.trim(),
          },
        });
        if (isSettlement) return settled;
      }
      const entry = await tx.staffLedgerEntry.create({
        data: {
          tenantId: ctx.tenantId,
          branchId: dto.branchId ?? ctx.branchId ?? null,
          staffId: dto.staffId,
          staffName: dto.staffName,
          type: dto.type,
          amount: dto.amount,
          period: dto.period,
          // Igual que al corregir: incentivo y descuento no mueven plata, así
          // que no llevan medio de pago (antes se guardaba lo que llegara).
          method: DISBURSING_TYPES.includes(dto.type)
            ? (dto.method ?? 'CASH')
            : null,
          accountLabel: DISBURSING_TYPES.includes(dto.type)
            ? (dto.accountLabel ?? null)
            : null,
          coversFrom: dto.coversFrom ? new Date(dto.coversFrom) : null,
          coversTo: dto.coversTo ? new Date(dto.coversTo) : null,
          note: dto.note ?? null,
          ...(dto.date ? { date: ledgerDate(dto.date) } : {}),
        },
      });
      await this.syncPayrollExpense(tx, ctx, entry, dto);
      return entry;
    });
  }

  /**
   * Corregir un movimiento ya registrado (el valor, el mes, el medio, la nota).
   * El gasto ligado se reescribe con él: corregir el pago corrige Finanzas.
   */
  async updateLedgerEntry(
    ctx: TenantContext,
    id: string,
    dto: UpdateLedgerEntryDto,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const current = await tx.staffLedgerEntry.findFirst({
        where: { id, tenantId: ctx.tenantId },
      });
      if (!current) throw new NotFoundException('Ledger entry not found');
      const type = dto.type ?? current.type;
      // El total del mes se define de nuevo o se borra; no es un movimiento.
      if (type === 'SETTLEMENT' || current.type === 'SETTLEMENT') {
        throw new BadRequestException(
          'El total del mes se cambia definiéndolo de nuevo',
        );
      }
      // Incentivo y descuento no tienen medio de pago: no salió plata.
      const disbursing = DISBURSING_TYPES.includes(type);
      const method = dto.method !== undefined ? dto.method : current.method;
      const entry = await tx.staffLedgerEntry.update({
        where: { id },
        data: {
          type,
          amount: dto.amount ?? current.amount,
          period: dto.period ?? current.period,
          method: disbursing ? (method ?? 'CASH') : null,
          accountLabel: disbursing
            ? dto.accountLabel !== undefined
              ? dto.accountLabel
              : current.accountLabel
            : null,
          note: dto.note !== undefined ? dto.note : current.note,
          ...(dto.date ? { date: ledgerDate(dto.date) } : {}),
        },
      });
      await this.syncPayrollExpense(tx, ctx, entry, dto);
      return entry;
    });
  }

  async deleteLedgerEntry(ctx: TenantContext, id: string) {
    await this.prisma.$transaction(async (tx) => {
      // deleteMany con scope de tenant evita borrar de otros tenants.
      const res = await tx.staffLedgerEntry.deleteMany({
        where: { id, tenantId: ctx.tenantId },
      });
      if (res.count === 0)
        throw new NotFoundException('Ledger entry not found');
      await dropOwnerPaidFunding(tx, payrollExpenseId(id));
      await tx.expense.deleteMany({
        where: { id: payrollExpenseId(id), tenantId: ctx.tenantId },
      });
    });
  }

  /**
   * El pago de nómina ES un gasto: sale plata de la caja. Se escribe solo, con
   * id derivado (`payexp_<movimiento>`), así que es idempotente y se borra con
   * el movimiento. Mismo patrón que el flete de retail (`syncShippingExpense`).
   *
   * Solo PAGO y ADELANTO. El préstamo no es gasto (vuelve), y el incentivo y el
   * descuento mueven lo que se le debe, no la caja: la caja se mueve cuando se
   * le paga.
   */
  private async syncPayrollExpense(
    tx: Prisma.TransactionClient,
    ctx: TenantContext,
    entry: StaffLedgerEntry,
    source: PayrollMoneySource = {},
  ) {
    const branchId = entry.branchId ?? ctx.branchId;
    const id = payrollExpenseId(entry.id);
    // Corregido a préstamo, incentivo o descuento: deja de ser gasto.
    if (!EXPENSE_TYPES.includes(entry.type) || !branchId) {
      await dropOwnerPaidFunding(tx, id);
      await tx.expense.deleteMany({ where: { id, tenantId: entry.tenantId } });
      return;
    }
    // Pagar la nómina después de cerrar caja no descuadra ese cierre.
    const current = await tx.expense.findUnique({
      where: { id },
      select: { incurredAt: true, paidOutsideBusiness: true },
    });
    const closing = {
      closings: await closingsOfDay(
        tx,
        { tenantId: entry.tenantId, branchId },
        entry.date,
      ),
      now: new Date(),
    };
    const incurredAt = current
      ? editedInstant(entry.date, current.incurredAt, closing)
      : movementInstant(entry.date, closing);
    const data = {
      tenantId: entry.tenantId,
      branchId,
      category: 'PAYROLL',
      concept: `Nómina ${entry.staffName} · ${entry.type === 'ADVANCE' ? 'adelanto' : 'pago'} ${entry.period}`,
      amountCOP: entry.amount,
      incurredAt,
      sourceType: 'STAFF_LEDGER',
      sourceId: entry.id,
      note:
        [
          entry.method === 'TRANSFER'
            ? `Transferencia${entry.accountLabel ? ` ${entry.accountLabel}` : ''}`
            : 'Efectivo',
          entry.note,
        ]
          .filter(Boolean)
          .join(' · ') || null,
    };
    // De qué cuenta salió: lo que no se dice se conserva (pudo asignarse en Caja).
    const account = await payrollAccountData(
      tx,
      branchId,
      entry.tenantId,
      source,
    );
    await tx.expense.upsert({
      where: { id },
      create: { id, ...data, ...account },
      update: { ...data, ...account },
    });
    await syncOwnerPaidExpense(tx, id, {
      wasOutside: current?.paidOutsideBusiness === true,
      userId: ctx.userId,
    });
  }

  // ── Lo ganado por comisión ──────────────────────────────────────────────────
  /**
   * Base de la comisión en el mes: los servicios que cada persona prestó y
   * quedaron completados, por el día en que se prestaron (no el agendado), con
   * el precio de la cita. Hasta hoy si el mes está en curso: es "lo que lleva
   * ganado". Hoy solo barbería/gimnasio tienen servicios con persona asignada;
   * las demás verticales devuelven vacío.
   */
  async getEarnings(ctx: TenantContext, period: string) {
    const [y, m] = period.split('-').map(Number);
    // Límites del mes en hora Colombia (UTC−5, sin horario de verano).
    const from = new Date(Date.UTC(y, m - 1, 1, 5));
    const to = new Date(Date.UTC(y, m, 1, 5));
    const appts = await this.prisma.barberAppointment.findMany({
      where: {
        tenantId: ctx.tenantId,
        ...(ctx.branchId ? { branchId: ctx.branchId } : {}),
        staffId: { not: null },
        status: { in: COMPLETED_STATUS_VARIANTS },
        OR: [
          { servedAt: { gte: from, lt: to } },
          { servedAt: null, scheduledAt: { gte: from, lt: to } },
        ],
      },
      select: {
        staffId: true,
        priceCOP: true,
        service: { select: { priceCOP: true } },
      },
    });
    const byStaff = new Map<
      string,
      { servicesCount: number; salesCOP: number }
    >();
    for (const a of appts) {
      const row = byStaff.get(a.staffId!) ?? { servicesCount: 0, salesCOP: 0 };
      row.servicesCount += 1;
      row.salesCOP += a.priceCOP ?? a.service.priceCOP;
      byStaff.set(a.staffId!, row);
    }
    return [...byStaff].map(([staffId, row]) => ({ staffId, period, ...row }));
  }
}

interface PayrollMoneySource {
  moneyAccountId?: string | null;
  paidOutsideBusiness?: boolean;
}

/**
 * De dónde salió el pago de nómina, igual que en un gasto: una cuenta de la
 * sede, "por fuera" (lo pagó el dueño), o nada si no se dijo (se conserva).
 */
async function payrollAccountData(
  tx: Prisma.TransactionClient,
  branchId: string,
  tenantId: string,
  source: PayrollMoneySource,
): Promise<{
  moneyAccountId?: string | null;
  paidOutsideBusiness?: boolean | null;
}> {
  if (source.paidOutsideBusiness) {
    return { moneyAccountId: null, paidOutsideBusiness: true };
  }
  if (source.moneyAccountId === undefined) return {};
  if (source.moneyAccountId) {
    const account = await tx.moneyAccount.findFirst({
      where: { id: source.moneyAccountId, tenantId, branchId },
      select: { id: true },
    });
    if (!account) throw new BadRequestException('Esa cuenta no existe');
  }
  return { moneyAccountId: source.moneyAccountId, paidOutsideBusiness: null };
}
