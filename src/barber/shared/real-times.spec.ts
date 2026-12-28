import {
  median,
  serviceDurations,
  staffPunctuality,
  type RealTimeRow,
} from './real-times';

const start = new Date('2026-12-28T15:00:00Z');
const row = (
  minutes: number | null,
  delayMin: number,
  extra: Partial<RealTimeRow> = {},
): RealTimeRow => ({
  serviceId: 'corte',
  staffId: 'sergio',
  startedAt: start,
  endedAt:
    minutes === null ? null : new Date(start.getTime() + minutes * 60_000),
  events: [{ kind: 'STARTED', detail: { to: start.toISOString(), delayMin } }],
  ...extra,
});
const times = (n: number, make: () => RealTimeRow) =>
  Array.from({ length: n }, make);

describe('duración real', () => {
  it('con menos de 10 citas medidas no concluye nada', () => {
    expect(serviceDurations(times(9, () => row(40, 0)))).toEqual([
      { serviceId: 'corte', samples: 9, realMinutes: null },
    ]);
  });

  it('usa la mediana: un "Terminar" olvidado 5 horas no la mueve', () => {
    const [r] = serviceDurations([row(300, 0), ...times(10, () => row(38, 0))]);
    expect(r).toEqual({ serviceId: 'corte', samples: 11, realMinutes: 38 });
  });

  it('no mide lo que nadie empezó, lo deshecho ni un toque por error', () => {
    const none = row(40, 0, { events: [] });
    const undone = row(40, 0, {
      events: [{ kind: 'STARTED', detail: { to: '2026-12-28T14:00:00.000Z' } }],
    });
    expect(serviceDurations([none, undone, row(1, 0), row(null, 0)])).toEqual(
      [],
    );
  });

  it('cuenta a quien llegó sin cita, pero no para la puntualidad', () => {
    const walkIns = times(10, () =>
      row(25, 0, { events: [{ kind: 'CREATED', detail: { walkIn: true } }] }),
    );
    expect(serviceDurations(walkIns)[0].realMinutes).toBe(25);
    expect(staffPunctuality(walkIns)).toEqual([]);
  });

  it('solo mira las 30 más recientes', () => {
    const rows = [
      ...times(30, () => row(45, 0)),
      ...times(60, () => row(20, 0)),
    ];
    expect(serviceDurations(rows)[0]).toMatchObject({
      samples: 30,
      realMinutes: 45,
    });
  });
});

it('puntualidad: retraso típico y cuántas pasaron de 10 minutos', () => {
  const rows = [
    ...times(6, () => row(null, 4)),
    ...times(5, () => row(30, 18)),
  ];
  expect(staffPunctuality(rows)).toEqual([
    { staffId: 'sergio', samples: 11, delayMinutes: 4, lateCount: 5 },
  ]);
});

it('mediana con cantidad par', () => expect(median([10, 40, 20, 30])).toBe(25));
