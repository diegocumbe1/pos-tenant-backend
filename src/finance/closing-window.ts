import {
  addCalendarDaysCO,
  calendarDayCO,
  clockTimeCO,
  dayEndCO,
  dayStartCO,
} from '../common/date.util';

/**
 * Qué cubre cada cierre de caja, sin base de datos.
 *
 * Un cierre corta en el INSTANTE en que se contó la plata: lo cobrado un minuto
 * después es del siguiente. Los gastos, retiros y traslados solo guardan el día
 * (se escriben a mediodía); esos se comparan por día.
 */

export const CLOSING_KINDS = ['SHIFT', 'DAY', 'WEEK', 'RANGE'] as const;
export type ClosingKind = (typeof CLOSING_KINDS)[number];

/** Antes de esta hora todavía es la noche anterior: un bar cierra a la 1 a. m. */
export const BUSINESS_DAY_START = '05:00';
const BUSINESS_DAY_START_MS = 5 * 60 * 60 * 1000;

const NOON_MS = 12 * 60 * 60 * 1000;

/** Mediodía Colombia: así se guarda una fecha sin hora. */
export function noonCO(day: string): Date {
  return new Date(dayStartCO(day).getTime() + NOON_MS);
}

/** El día al que pertenece un instante para el negocio (la madrugada es de ayer). */
export function businessDayOf(at: Date): string {
  const day = calendarDayCO(at);
  return clockTimeCO(at) < BUSINESS_DAY_START
    ? addCalendarDaysCO(day, -1)
    : day;
}

/** Desde y hasta qué instante va un día del negocio: de 5 a. m. a 5 a. m. */
export function businessDayStart(day: string): Date {
  return new Date(dayStartCO(day).getTime() + BUSINESS_DAY_START_MS);
}

export function businessDayEnd(day: string): Date {
  return new Date(dayEndCO(day).getTime() + BUSINESS_DAY_START_MS);
}

/** true si la fecha se guardó sin hora: mediodía o medianoche exactos. */
export function isDateOnly(at: Date): boolean {
  const start = dayStartCO(calendarDayCO(at)).getTime();
  const offset = at.getTime() - start;
  return offset === 0 || offset === NOON_MS;
}

/**
 * Cuándo se contó. Los cierres viejos no guardaron la hora, pero sí cuándo se
 * crearon: si se hicieron ese mismo día (o esa madrugada), esa es la hora.
 */
export function closingInstant(closing: {
  day: string;
  closedAt?: Date | null;
  createdAt?: Date | null;
}): Date {
  if (closing.closedAt) return closing.closedAt;
  const { createdAt, day } = closing;
  if (
    createdAt &&
    (calendarDayCO(createdAt) === day || businessDayOf(createdAt) === day)
  ) {
    return createdAt;
  }
  return dayEndCO(day);
}

/**
 * El corte de un cierre nuevo. Sin hora: ahora si es el día en curso, o el final
 * del día si es uno anterior. Una hora de madrugada es la noche de ese día.
 */
export function resolveClosingInstant(
  day: string,
  time: string | undefined,
  now: Date,
): Date {
  if (time) {
    const date = time < BUSINESS_DAY_START ? addCalendarDaysCO(day, 1) : day;
    return new Date(`${date}T${time}:00.000-05:00`);
  }
  if (day === calendarDayCO(now) || day === businessDayOf(now)) return now;
  return dayEndCO(day);
}

/** ¿Este movimiento ya estaba cuando se contó la plata de ese cierre? */
export function covers(closing: { day: string; closedAt: Date }, at: Date) {
  return isDateOnly(at)
    ? calendarDayCO(at) <= closing.day
    : at.getTime() <= closing.closedAt.getTime();
}

/** Los cierres del día en que cae un movimiento. null = ese día no se cerró. */
export interface DayClosings {
  count: number;
  /** A qué hora fue el último. */
  lastAt: Date;
}

interface MomentOptions {
  closings: DayClosings | null;
  /** Lo que dijo la persona. undefined = no se le preguntó. */
  beforeClosing?: boolean;
  now: Date;
}

/**
 * Con qué instante se guarda un movimiento que solo trae el día, si ese día ya
 * se contó la caja. Sin decirlo: uno de hoy es posterior al conteo (no descuadra
 * un cierre ya hecho) y uno de un día pasado es algo que faltó anotar.
 */
export function movementInstant(at: Date, opts: MomentOptions): Date {
  const { closings, now } = opts;
  if (!isDateOnly(at) || !closings) return at;
  const day = calendarDayCO(at);
  const isToday = day === calendarDayCO(now);
  const canBeAfter = calendarDayCO(closings.lastAt) === day;
  if (canBeAfter && !(opts.beforeClosing ?? !isToday)) {
    if (isToday) return now;
    // La hora real no se sabe: basta con que quede después del conteo.
    const after = new Date(closings.lastAt.getTime() + 1000);
    return calendarDayCO(after) === day ? after : at;
  }
  // Con varias jornadas, "antes de contar" es antes de la última: a mediodía
  // caería en la primera.
  if (closings.count < 2) return at;
  return canBeAfter ? closings.lastAt : dayEndCO(day);
}

/**
 * Al editar: si el día no cambió y nadie dijo otra cosa se respeta la hora que
 * tenía, para que corregir la nota de un gasto no lo pase de un cierre a otro.
 */
export function editedInstant(
  at: Date,
  current: Date,
  opts: MomentOptions,
): Date {
  const sameDay = calendarDayCO(at) === calendarDayCO(current);
  if (isDateOnly(at) && sameDay && opts.beforeClosing === undefined) {
    return current;
  }
  return movementInstant(at, opts);
}

interface ClosingReader {
  cashClosing: {
    findMany(args: {
      where: {
        tenantId: string;
        branchId: string;
        day: string;
        deletedAt: null;
      };
      select: { day: true; closedAt: true; createdAt: true };
    }): Promise<Array<{ day: string; closedAt: Date | null; createdAt: Date }>>;
  };
}

/** Los cierres de esta sede en el día de un movimiento. */
export async function closingsOfDay(
  db: ClosingReader,
  scope: { tenantId: string; branchId: string },
  at: Date,
): Promise<DayClosings | null> {
  const rows = await db.cashClosing.findMany({
    where: {
      tenantId: scope.tenantId,
      branchId: scope.branchId,
      day: calendarDayCO(at),
      deletedAt: null,
    },
    select: { day: true, closedAt: true, createdAt: true },
  });
  if (!rows.length) return null;
  const lastAt = Math.max(...rows.map((r) => closingInstant(r).getTime()));
  return { count: rows.length, lastAt: new Date(lastAt) };
}
