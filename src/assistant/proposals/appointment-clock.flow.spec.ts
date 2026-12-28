import { AppointmentClockFlow, ClockPayload } from './appointment-clock.flow';
import { findSlotClashes } from '../../barber/shared/slot-conflict';

jest.mock('../../barber/shared/slot-conflict', () => ({
  findSlotClashes: jest.fn(),
}));

const NOW = new Date('2026-12-28T15:00:00-05:00');
const at = (hhmm: string) => new Date(`2026-12-28T${hhmm}:00-05:00`);
const row = (
  id: string,
  customer: string,
  staff: string,
  from: string,
  to: string,
) => ({
  id,
  staffId: staff,
  serviceId: 'v1',
  status: 'CONFIRMED',
  startedAt: null,
  scheduledAt: at(from),
  scheduledEnd: at(to),
  customer: { name: customer },
  service: { name: 'Corte' },
  staff: { name: staff },
});
const JUAN = row('a1', 'Juan Pérez', 'Sergio', '14:50', '15:20');
const ANA = row('a2', 'Ana Gómez', 'Sergio', '15:30', '16:00');
const LUIS = row('a3', 'Luis Mora', 'Sergio', '16:00', '16:30');
const JUAN2 = row('a4', 'Juan Díaz', 'Laura', '16:00', '16:30');
const ORIGIN = { channel: 'WHATSAPP', proposalId: 'p1' } as never;

function setup(rows = [JUAN, ANA, LUIS, JUAN2], vertical = 'barber') {
  const prisma = {
    barberAppointment: { findMany: jest.fn().mockResolvedValue(rows) },
  };
  const clock = {
    start: jest.fn().mockResolvedValue({ followUp: null }),
    finish: jest.fn().mockResolvedValue({ followUp: null }),
    shift: jest.fn().mockResolvedValue({ appointments: [ANA], skipped: [] }),
  };
  const flow = new AppointmentClockFlow(
    prisma as never,
    { contextFor: jest.fn().mockResolvedValue({ branchId: 'b1' }) } as never,
    clock as never,
  );
  const scope = {
    business: { id: 't1', name: 'Studio', vertical: { code: vertical } },
    actor: { isRoot: false, accessibleBranches: ['b1'] },
  } as never;
  const say = (text: string) => flow.next(flow.start(text), scope, 'b1');
  return { prisma, clock, flow, scope, say };
}

beforeEach(() => {
  jest.useFakeTimers({ now: NOW });
  (findSlotClashes as jest.Mock).mockResolvedValue({
    confirmed: [],
    pending: [],
  });
});
afterEach(() => jest.useRealTimers());

it('solo atiende negocios con agenda', () => {
  const { flow, scope } = setup([], 'retail');
  expect(flow.guard(scope)).toContain('no maneja agenda');
});

it('con dos Juanes pregunta cuál, y sin coincidencias muestra las reales', async () => {
  const { say } = setup();
  const twice = await say('empieza la cita de Juan');
  expect(twice.type).toBe('ask');
  expect((twice as { payload: ClockPayload }).payload.options).toHaveLength(2);
  const none = await say('empieza la cita de Marta');
  expect(JSON.stringify(none)).toContain('No encontré una cita de');
  expect((none as { payload: ClockPayload }).payload.options).toHaveLength(4);
});

it('empieza a la hora en que se escribió, aunque se confirme después', async () => {
  const { say, flow, scope, clock } = setup();
  const step = await say('empieza la cita de Juan Pérez');
  if (step.type !== 'ready') throw new Error(step.type);
  jest.setSystemTime(at('15:04'));
  await flow.execute(step.payload, scope, 'b1', '1234', ORIGIN);
  expect(clock.start).toHaveBeenCalledWith(
    { branchId: 'b1' },
    'a1',
    { at: NOW.toISOString() },
    ORIGIN,
  );
});

it('no ejecuta si la cita se movió después del borrador', async () => {
  const { say, flow, scope, clock, prisma } = setup();
  const step = await say('empieza la cita de Juan Pérez');
  if (step.type !== 'ready') throw new Error(step.type);
  prisma.barberAppointment.findMany.mockResolvedValue([
    { ...JUAN, scheduledAt: at('15:10') },
  ]);
  await expect(
    flow.execute(step.payload, scope, 'b1', '1234', ORIGIN),
  ).rejects.toThrow('cambió');
  expect(clock.start).not.toHaveBeenCalled();
});

it('si choca con la siguiente, pregunta antes de mover las dos', async () => {
  const { say, flow, scope } = setup();
  (findSlotClashes as jest.Mock).mockImplementation(
    (_p, { excludeId }: { excludeId: string }) =>
      Promise.resolve({
        confirmed:
          excludeId === 'a2'
            ? [
                {
                  id: 'a3',
                  customerName: 'Luis Mora',
                  scheduledAt: at('16:00'),
                },
              ]
            : [],
        pending: [],
      }),
  );
  const ask = await say('corre la cita de Ana 15 minutos');
  if (ask.type !== 'ask') throw new Error(ask.type);
  expect(ask.payload.awaiting).toBe('next');
  const yes = flow.applyAnswer(ask.payload, '1');
  const ready = await flow.next(yes!, scope, 'b1');
  if (ready.type !== 'ready') throw new Error(ready.type);
  expect(ready.payload.targets?.map((t) => t.id)).toEqual(['a2', 'a3']);
});

it('no promete una hora pasada ni un choque con otra persona', async () => {
  const { say } = setup();
  expect((await say('adelanta la cita de Ana 2 horas')).type).toBe('abort');
  expect((await say('empieza la cita de Juan Pérez a las 4')).type).toBe(
    'abort',
  );
  (findSlotClashes as jest.Mock).mockResolvedValue({
    confirmed: [{ id: 'x', customerName: 'Otra', scheduledAt: at('16:20') }],
    pending: [],
  });
  expect((await say('corre la cita de Luis 15 minutos')).type).toBe('abort');
});
