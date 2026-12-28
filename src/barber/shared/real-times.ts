/**
 * La agenda aprende: cuánto dura de verdad cada servicio y qué tan puntual
 * empieza cada quien. Módulo puro.
 *
 * Solo cuentan citas MEDIDAS: las que alguien empezó con "Empezar" o "Atender
 * ahora". Una que solo se terminó toma como inicio la hora agendada, y con eso
 * no se puede decir cuánto duró.
 */
export const MIN_SAMPLES = 10;
export const MAX_SAMPLES = 30;
/** Menos que esto es un toque por error, no un servicio. */
const MIN_REAL_MINUTES = 5;
/** Igual que "Va tarde" en la agenda. */
export const LATE_AFTER_MIN = 10;

export type RealTimeRow = {
  serviceId: string;
  staffId: string | null;
  startedAt: Date;
  endedAt: Date | null;
  events: Array<{ kind: string; detail: unknown }>;
};

type EventDetail = { to?: string; delayMin?: number; walkIn?: boolean } | null;

/** Mediana: un día raro, o un "Terminar" olvidado, no mueve el resultado. */
export function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2);
}

/** El "Empezar" que sigue vigente (uno deshecho ya no coincide con la hora). */
function startEvent(row: RealTimeRow): EventDetail {
  const at = row.startedAt.toISOString();
  const event = row.events.find(
    (e) => e.kind === 'STARTED' && (e.detail as EventDetail)?.to === at,
  );
  return (event?.detail as EventDetail) ?? null;
}

const isWalkIn = (row: RealTimeRow) =>
  row.events.some(
    (e) => e.kind === 'CREATED' && (e.detail as EventDetail)?.walkIn === true,
  );

function groupBy<T>(items: T[], key: (item: T) => string | null) {
  const map = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    if (k) map.set(k, [...(map.get(k) ?? []), item]);
  }
  return map;
}

/** `rows` de la más reciente a la más vieja. */
export function serviceDurations(rows: RealTimeRow[]) {
  const measured = rows.flatMap((row) => {
    if (!row.endedAt || (!startEvent(row) && !isWalkIn(row))) return [];
    const minutes = Math.round(
      (row.endedAt.getTime() - row.startedAt.getTime()) / 60_000,
    );
    return minutes >= MIN_REAL_MINUTES
      ? [{ serviceId: row.serviceId, minutes }]
      : [];
  });
  return [...groupBy(measured, (m) => m.serviceId)].map(([serviceId, list]) => {
    const minutes = list.slice(0, MAX_SAMPLES).map((m) => m.minutes);
    return {
      serviceId,
      samples: minutes.length,
      realMinutes: minutes.length >= MIN_SAMPLES ? median(minutes) : null,
    };
  });
}

export function staffPunctuality(rows: RealTimeRow[]) {
  const started = rows.flatMap((row) => {
    const delay = startEvent(row)?.delayMin;
    return row.staffId && typeof delay === 'number'
      ? [{ staffId: row.staffId, delay }]
      : [];
  });
  return [...groupBy(started, (s) => s.staffId)].map(([staffId, list]) => {
    const delays = list.slice(0, MAX_SAMPLES).map((s) => s.delay);
    const enough = delays.length >= MIN_SAMPLES;
    return {
      staffId,
      samples: delays.length,
      delayMinutes: enough ? median(delays) : null,
      lateCount: enough ? delays.filter((d) => d > LATE_AFTER_MIN).length : 0,
    };
  });
}
