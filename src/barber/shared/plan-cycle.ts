// Mes de plan: el cupo de sesiones por mes se cuenta desde el día en que
// arrancó el plan, no por mes calendario. Plan del 26 de octubre: el primer mes
// va del 26-oct al 25-nov, el segundo del 26-nov al 25-dic. Sin fecha de
// inicio, el mes calendario.
//
// Todo en días 'YYYY-MM-DD' (calendario colombiano), sin horas.

/** N meses calendario después. Sin ese día en el mes (31-ene + 1), el último. */
export function addMonthsDay(day: string, months: number): string {
  const [y, m, d] = day.split('-').map(Number);
  const target = new Date(Date.UTC(y, m - 1 + months, 1));
  const lastDay = new Date(
    Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0),
  ).getUTCDate();
  target.setUTCDate(Math.min(d, lastDay));
  return target.toISOString().slice(0, 10);
}

function previousDay(day: string): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
}

/** Un período congelado del plan: [start, end], ambos inclusive. */
export type FreezeRange = { start: string; end: string };

function addDay(day: string, n: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + n);
  return date.toISOString().slice(0, 10);
}

function lengthOf(f: FreezeRange): number {
  return Math.round((Date.parse(`${f.end}T00:00:00Z`) - Date.parse(`${f.start}T00:00:00Z`)) / 86_400_000) + 1;
}

/**
 * "Tiempo de plan": el calendario sin los días congelados. Congelar 10 días
 * corre 10 días todo lo que viene después (el mes de plan, el cupo). Un día
 * dentro de una congelación cae en el día de plan en que se congeló.
 */
export function toPlanDay(day: string, freezes: FreezeRange[] = []): string {
  let shift = 0;
  for (const f of freezes) {
    if (f.end < day) shift += lengthOf(f);
    else if (f.start <= day) shift += lengthOf({ start: f.start, end: day });
  }
  return addDay(day, -shift);
}

/** El día del calendario que corresponde a un día de plan (inverso de `toPlanDay`). */
export function toCalendarDay(planDay: string, freezes: FreezeRange[] = []): string {
  let day = planDay;
  for (const f of [...freezes].sort((a, b) => a.start.localeCompare(b.start))) {
    if (f.start <= day) day = addDay(day, lengthOf(f));
  }
  return day;
}

/** El mes de plan que contiene `day`: [start, end], ambos inclusive. */
export function planCycle(
  startsOn: string | null,
  day: string,
  freezes: FreezeRange[] = [],
): { start: string; end: string } {
  // Con congelaciones, el mes se calcula en tiempo de plan y se devuelve en
  // fechas del calendario (el mes que tuvo una congelación dura más).
  if (startsOn && freezes.length > 0) {
    const cycle = planCycle(startsOn, toPlanDay(day, freezes));
    return {
      start: toCalendarDay(cycle.start, freezes),
      // El último día del mes: el anterior al primero del siguiente.
      end: addDay(toCalendarDay(addDay(cycle.end, 1), freezes), -1),
    };
  }
  if (!startsOn) {
    const start = `${day.slice(0, 7)}-01`;
    return { start, end: previousDay(addMonthsDay(start, 1)) };
  }
  if (day < startsOn) {
    return { start: startsOn, end: previousDay(addMonthsDay(startsOn, 1)) };
  }
  // Meses enteros transcurridos; se ajusta por si el día del mes no alcanza.
  const [sy, sm] = startsOn.split('-').map(Number);
  const [dy, dm] = day.split('-').map(Number);
  let k = (dy - sy) * 12 + (dm - sm);
  if (addMonthsDay(startsOn, k) > day) k -= 1;
  const start = addMonthsDay(startsOn, k);
  return { start, end: previousDay(addMonthsDay(startsOn, k + 1)) };
}

/** Cuántos de esos días caen en el mes de plan de `day`. */
export function usedInCycle(
  startsOn: string | null,
  day: string,
  days: string[],
  freezes: FreezeRange[] = [],
): { start: string; end: string; used: number } {
  const cycle = planCycle(startsOn, day, freezes);
  return {
    ...cycle,
    used: days.filter((d) => d >= cycle.start && d <= cycle.end).length,
  };
}

/** Un plan con fechas: lo que se eligió al venderlo o renovarlo. */
export type PlanSpan = {
  id: string;
  start: string;
  end: string;
  freezes?: FreezeRange[];
};

/** Un tramo del estado de cuenta. `planId` null = sin plan esos días. */
export type AccountPeriod = {
  start: string;
  end: string;
  planId: string | null;
  /** Días sin plan cortados por el inicio del siguiente (menos de un mes). */
  partial: boolean;
};

/** Días sueltos al final de un plan (30 días en febrero) que no son otro mes. */
const TAIL_DAYS = 3;

/**
 * El estado de cuenta partido en tramos seguidos, desde `from` hasta hoy. Manda
 * lo que se eligió: un plan del 20-nov al 11-dic es un tramo que cierra el
 * 11-dic, no el 19. Un plan de varios meses se parte por mes de plan, y los
 * días sin plan van de mes en mes hasta que empiece el siguiente.
 */
export function accountPeriods(
  plans: PlanSpan[],
  from: string,
  today: string,
): AccountPeriod[] {
  const periods: AccountPeriod[] = [];
  let cursor = from;
  while (cursor <= today) {
    const day = cursor;
    // Si dos planes se cruzan, el que empezó de último.
    const plan = plans
      .filter((p) => p.start <= day && day <= p.end)
      .sort((a, b) => b.start.localeCompare(a.start))[0];
    let end: string;
    let partial = false;
    if (plan) {
      end = planCycle(plan.start, day, plan.freezes).end;
      if (addDay(end, TAIL_DAYS) >= plan.end) end = plan.end;
    } else {
      end = previousDay(addMonthsDay(day, 1));
      const next = plans
        .map((p) => p.start)
        .filter((start) => start > day)
        .sort()[0];
      if (next && next <= end) {
        end = previousDay(next);
        partial = true;
      }
    }
    periods.push({ start: day, end, planId: plan?.id ?? null, partial });
    cursor = addDay(end, 1);
  }
  return periods;
}
