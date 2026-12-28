/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument -- base en memoria sin tipar */
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { BarberAppointmentClockService } from './barber-appointment-clock.service';

// Hoy a las 6:15 p. m. en Colombia.
const NOW = new Date('2026-12-28T23:15:00Z');
const at = (hhmm: string, day = '2026-12-28') =>
  new Date(`${day}T${hhmm}:00-05:00`);

type Row = Record<string, any>;

const row = (id: string, start: string, end: string, extra: Row = {}): Row => ({
  id,
  tenantId: 't1',
  branchId: 'b1',
  status: 'CONFIRMED',
  staffId: 's1',
  serviceId: 'corte',
  customerId: null,
  classSessionId: null,
  scheduledAt: at(start),
  scheduledEnd: at(end),
  startedAt: null,
  endedAt: null,
  servedAt: null,
  priceCOP: null,
  costCOP: null,
  customer: { name: id },
  staff: { userId: 'u-sergio', name: 'Sergio' },
  service: {
    name: 'Corte',
    priceCOP: 30000,
    costCOP: 5000,
    durationMin: 30,
    durationOptions: null,
  },
  ...extra,
});

/** Base en memoria: lo justo de los `where` que usan el reloj y los cruces. */
function setup(rows: Row[]) {
  const events: Row[] = [];
  const hit = (r: Row, where: Row): boolean =>
    Object.entries(where).every(([k, w]) => {
      const v = r[k];
      if (w === null || typeof w !== 'object') return v === w;
      if ('in' in w && !w.in.includes(v)) return false;
      if ('notIn' in w && w.notIn.includes(v)) return false;
      if ('not' in w && v === w.not) return false;
      if ('lt' in w && !(v < w.lt)) return false;
      if ('gt' in w && !(v > w.gt)) return false;
      if ('gte' in w && !(v >= w.gte)) return false;
      if ('lte' in w && !(v <= w.lte)) return false;
      return true;
    });
  const find = (id: string) => rows.find((r) => r.id === id)!;
  const prisma: any = {
    $transaction: (fn: (tx: unknown) => unknown) => fn(prisma),
    barberAppointment: {
      findUniqueOrThrow: ({ where }: Row) =>
        Promise.resolve({ ...find(where.id) }),
      findMany: ({ where }: Row) =>
        Promise.resolve(
          rows
            .filter((r) => hit(r, where))
            .sort((a, b) => a.scheduledAt - b.scheduledAt)
            .map((r) => ({ ...r })),
        ),
      update: ({ where, data }: Row) =>
        Promise.resolve({ ...Object.assign(find(where.id), data) }),
    },
    barberAppointmentEvent: {
      findFirst: ({ where }: Row) =>
        Promise.resolve(
          [...events]
            .reverse()
            .find((e) => e.id === where.appointmentId && e.kind === where.kind),
        ),
    },
  };
  const appointments: any = {
    logAppointmentEvent: (_tx: unknown, _ctx: unknown, id: string, e: Row) =>
      events.push({ id, ...e }),
    syncCustomerVisits: jest.fn(),
  };
  const service = new BarberAppointmentClockService(
    prisma,
    { assertScopedRecord: () => Promise.resolve() } as any,
    appointments,
  );
  return { service, find, events };
}

const ctx = (perms: string[], userId = 'u-dueño'): any => ({
  tenantId: 't1',
  branchId: 'b1',
  userId,
  isRoot: false,
  permissions: new Set(perms),
});
const owner = ctx(['barber:appointments:write']);

beforeEach(() => jest.useFakeTimers().setSystemTime(NOW));
afterEach(() => jest.useRealTimers());

describe('empezar', () => {
  it('corre la cita a la hora real, conserva la duración y ofrece la siguiente', async () => {
    const { service, find, events } = setup([
      row('Juan', '18:00', '18:30'),
      row('Ana', '18:30', '19:00'),
      row('Luis', '19:00', '19:30'),
    ]);
    const { followUp } = await service.start(owner, 'Juan', {});
    expect(find('Juan')).toMatchObject({
      status: 'IN_PROGRESS',
      startedAt: at('18:15'),
      scheduledAt: at('18:15'),
      scheduledEnd: at('18:45'),
      priceCOP: null,
    });
    expect(events[0].summary).toBe(
      'Empezó a las 18:15 (agendada 18:00, 15 min tarde)',
    );
    expect(followUp?.next.id).toBe('Ana');
    expect(followUp?.laneFreeAt).toBe(at('18:45').toISOString());
    expect(followUp?.later.map((l) => l.customerName)).toEqual(['Luis']);
  });

  it('a tiempo no ofrece nada, y otra persona no cuenta como siguiente', async () => {
    const { service } = setup([
      row('Juan', '18:15', '18:45'),
      row('Ana', '18:30', '19:00', { staffId: 's2' }),
    ]);
    expect((await service.start(owner, 'Juan', {})).followUp).toBeNull();
  });

  it('en canchas (sin especialista) el carril es la cancha', async () => {
    const { service } = setup([
      row('A', '18:00', '19:00', { staffId: null, serviceId: 'c1' }),
      row('B', '19:00', '20:00', { staffId: null, serviceId: 'c1' }),
      row('C', '19:00', '20:00', { staffId: null, serviceId: 'c2' }),
    ]);
    const { followUp } = await service.start(owner, 'A', {});
    expect(followUp?.next.id).toBe('B');
  });

  it('no trae a hoy la cita de mañana ni acepta horas futuras', async () => {
    const tomorrow = {
      scheduledAt: at('18:00', '2026-12-29'),
      scheduledEnd: at('18:30', '2026-12-29'),
    };
    const { service } = setup([
      row('Juan', '18:00', '18:30', tomorrow),
      row('Ana', '18:30', '19:00'),
    ]);
    await expect(service.start(owner, 'Juan', {})).rejects.toThrow('otro día');
    await expect(
      service.start(owner, 'Ana', { at: at('19:00').toISOString() }),
    ).rejects.toThrow('todavía no llega');
  });

  it('el especialista solo toca las suyas; una clase no se empieza aquí', async () => {
    const { service } = setup([
      row('Juan', '18:00', '18:30'),
      row('Clase', '18:00', '18:30', { classSessionId: 'k' }),
    ]);
    const read = ['barber:appointments:read'];
    await expect(
      service.start(ctx(read, 'otro'), 'Juan', {}),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      service.start(ctx(read, 'u-sergio'), 'Juan', {}),
    ).resolves.toBeTruthy();
    await expect(service.start(owner, 'Clase', {})).rejects.toThrow('Clases');
  });
});

describe('deshacer', () => {
  it('vuelve a la hora y al estado de antes', async () => {
    const { service, find } = setup([
      row('Juan', '18:00', '18:30', { status: 'SCHEDULED' }),
    ]);
    await service.start(owner, 'Juan', {});
    await service.undo(owner, 'Juan');
    expect(find('Juan')).toMatchObject({
      status: 'SCHEDULED',
      startedAt: null,
      scheduledAt: at('18:00'),
      scheduledEnd: at('18:30'),
    });
    await expect(service.undo(owner, 'Juan')).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });
});

describe('deshacer Terminar', () => {
  it('sigue en curso, con su espacio y sin precio congelado, aunque pise la siguiente', async () => {
    const { service, find } = setup([
      row('Juan', '18:00', '18:30'),
      row('Ana', '18:30', '19:00'),
    ]);
    await service.start(owner, 'Juan', {});
    await service.finish(owner, 'Juan', {});
    await service.undo(owner, 'Juan');
    expect(find('Juan')).toMatchObject({
      status: 'IN_PROGRESS',
      startedAt: at('18:15'),
      endedAt: null,
      servedAt: null,
      scheduledEnd: at('18:45'),
      priceCOP: null,
    });
  });
});

describe('terminar', () => {
  it('antes de tiempo libera el espacio y no cambia el precio', async () => {
    const { service, find } = setup([row('Juan', '18:00', '18:30')]);
    await service.finish(owner, 'Juan', {});
    expect(find('Juan')).toMatchObject({
      status: 'COMPLETED',
      startedAt: at('18:00'),
      endedAt: at('18:15'),
      scheduledEnd: at('18:15'),
      priceCOP: 30000,
      costCOP: 5000,
    });
  });

  it('tarde: respeta el precio pactado y avisa de la que está esperando', async () => {
    const { service, find } = setup([
      row('Juan', '17:30', '18:00', { priceCOP: 25000 }),
      row('Ana', '18:00', '18:30'),
    ]);
    const { followUp } = await service.finish(owner, 'Juan', {});
    expect(find('Juan').priceCOP).toBe(25000);
    expect(followUp?.next.id).toBe('Ana');
  });

  it('la que quedó abierta ayer pide la hora en vez de durar un día', async () => {
    const { service } = setup([
      row('Juan', '18:00', '18:30', {
        scheduledAt: at('18:00', '2026-12-27'),
        scheduledEnd: at('18:30', '2026-12-27'),
      }),
    ]);
    await expect(service.finish(owner, 'Juan', {})).rejects.toThrow('otro día');
  });
});

describe('correr las siguientes', () => {
  it('mueve varias seguidas sin que choquen entre ellas', async () => {
    const { service, find } = setup([
      row('Ana', '18:30', '19:00'),
      row('Luis', '19:00', '19:30'),
    ]);
    const r = await service.shift(owner, { ids: ['Ana', 'Luis'], minutes: 15 });
    expect(r.skipped).toEqual([]);
    expect(find('Ana').scheduledAt).toEqual(at('18:45'));
    expect(find('Luis').scheduledEnd).toEqual(at('19:45'));
  });

  it('la que choca se reporta y no se mueve', async () => {
    const { service, find } = setup([
      row('Ana', '18:30', '19:00'),
      row('Luis', '19:00', '19:30'),
    ]);
    const r = await service.shift(owner, { ids: ['Ana'], minutes: 15 });
    expect(r.skipped).toEqual([
      { id: 'Ana', reason: 'Choca con Luis (19:00–19:30)' },
    ]);
    expect(find('Ana').scheduledAt).toEqual(at('18:30'));
  });
});
