import { Prisma, PrismaClient } from '@prisma/client';

/**
 * Lo que comparte cada sembrador de demo: el negocio recién creado, el dueño y
 * utilidades de fechas y azar. Sale de `scripts/seed-demo-showcase.ts`, con la
 * diferencia de que aquí todo llega por parámetro (nada de estado de módulo):
 * varios visitantes pueden crear su demo al mismo tiempo.
 */
export interface SeedContext {
  prisma: PrismaClient;
  tenantId: string;
  branchId: string;
  ownerId: string;
  ownerName: string;
  roleIds: Record<string, string>;
  /** Días de historia hacia atrás. Corto a propósito: la demo no debe pesar. */
  days: number;
  now: Date;
  rnd: Rng;
}

// ─── Azar determinista por sandbox ───────────────────────────────────────────

export interface Rng {
  next(): number;
  between(min: number, max: number): number;
  int(min: number, max: number): number;
  chance(p: number): boolean;
  pick<T>(xs: readonly T[]): T;
  weighted<T extends { weight: number }>(xs: readonly T[]): T;
}

export function makeRng(seed: number): Rng {
  let a = seed | 0;
  const next = () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const between = (min: number, max: number) => min + next() * (max - min);
  return {
    next,
    between,
    int: (min, max) => Math.floor(between(min, max + 1)),
    chance: (p) => next() < p,
    pick: (xs) => xs[Math.floor(next() * xs.length)],
    weighted: (xs) => {
      const total = xs.reduce((s, x) => s + x.weight, 0);
      let r = next() * total;
      for (const x of xs) {
        r -= x.weight;
        if (r <= 0) return x;
      }
      return xs[xs.length - 1];
    },
  };
}

export const roundTo = (n: number, step: number) => Math.round(n / step) * step;
export const pad = (n: number, w = 2) => String(n).padStart(w, '0');
export const cop = (n: number) => `$${n.toLocaleString('es-CO')}`;

// ─── Fechas en hora Colombia (UTC-5, sin horario de verano) ──────────────────

export const CO_OFFSET_MS = 5 * 60 * 60_000;
export const DAY_MS = 86_400_000;

/** Fecha calendario de hoy en Colombia, como UTC a medianoche. */
export function todayCO(now: Date): Date {
  const local = new Date(now.getTime() - CO_OFFSET_MS);
  return new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()));
}

/** Instante `daysAgo` días atrás (negativo = futuro) a la hora local `hour:minute`; hour puede pasar de 24. */
export function atCO(now: Date, daysAgo: number, hour: number, minute = 0): Date {
  const day = todayCO(now).getTime() - daysAgo * DAY_MS;
  return new Date(day + (hour * 60 + minute) * 60_000 + CO_OFFSET_MS);
}

/** Fecha calendario (medianoche UTC) de `daysAgo` días atrás. */
export function dayCO(now: Date, daysAgo: number): Date {
  return new Date(todayCO(now).getTime() - daysAgo * DAY_MS);
}

/** 0 = domingo … 6 = sábado, del día local `daysAgo`. */
export function weekdayCO(now: Date, daysAgo: number): number {
  return dayCO(now, daysAgo).getUTCDay();
}

/** Hora local actual en Colombia, con decimales (14.5 = 2:30 p. m.). */
export function localHourCO(now: Date): number {
  return ((now.getTime() - CO_OFFSET_MS) / 3_600_000) % 24;
}

export const addMin = (d: Date, m: number) => new Date(d.getTime() + m * 60_000);

/** Crece suave a lo largo del periodo: los gráficos muestran tendencia al alza. */
export function trend(ctx: SeedContext, daysAgo: number): number {
  return 0.85 + 0.3 * (1 - daysAgo / Math.max(ctx.days, 1));
}

// ─── Piezas comunes ──────────────────────────────────────────────────────────

/** Usuarios que no inician sesión (meseros): existen para firmar las órdenes. */
export async function seedStaffUser(ctx: SeedContext, roleId: string, n: number, label: string): Promise<string> {
  const id = `${ctx.tenantId}-user-${label.toLowerCase()}-${n}`;
  await ctx.prisma.user.create({
    data: {
      id,
      tenantId: ctx.tenantId,
      email: `${label.toLowerCase()}${n}@${ctx.tenantId}.demo.local`,
      name: `${label} Demo ${n}`,
      roleId,
      userBranches: { create: { branchId: ctx.branchId } },
    },
  });
  return id;
}

export type ExpenseSeed = {
  category: string;
  concept: string;
  amountCOP: number;
  dayOfMonth?: number;
  everyDays?: number;
  jitter?: number;
};

export async function seedExpenses(ctx: SeedContext, rows: ExpenseSeed[]): Promise<number> {
  const data: Prisma.ExpenseCreateManyInput[] = [];
  for (const r of rows) {
    for (let d = ctx.days; d >= 0; d--) {
      const date = dayCO(ctx.now, d);
      const monthly = r.dayOfMonth !== undefined && date.getUTCDate() === r.dayOfMonth;
      const periodic = r.everyDays !== undefined && d % r.everyDays === 0;
      if (!monthly && !periodic) continue;
      const amount = r.jitter
        ? roundTo(r.amountCOP * ctx.rnd.between(1 - r.jitter, 1 + r.jitter), 1000)
        : r.amountCOP;
      data.push({
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        category: r.category,
        concept: r.concept,
        amountCOP: amount,
        incurredAt: atCO(ctx.now, d, 10),
        frequency: monthly ? 'MONTHLY' : 'ONE_TIME',
        isRecurring: monthly,
      });
    }
  }
  if (data.length) await ctx.prisma.expense.createMany({ data });
  return data.length;
}

/** Contadores del cliente de agenda: los mismos que mantiene syncCustomerVisits. */
export async function syncBarberCustomerCounters(ctx: SeedContext): Promise<void> {
  await ctx.prisma.$executeRaw`
    UPDATE barber_customers c SET "totalVisits" = s.n, "lastVisitAt" = s.last
    FROM (
      SELECT "customerId", count(*)::int n, max("servedAt") last
      FROM barber_appointments
      WHERE "tenantId" = ${ctx.tenantId} AND status = 'COMPLETED'
      GROUP BY "customerId"
    ) s
    WHERE c.id = s."customerId"`;
}
