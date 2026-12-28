import {
  isClockCaptureStart,
  parseClockMessage,
} from './appointment-clock-capture';
import { captureKindOf } from './capture-kind';
import { resolveHour } from './appointment-clock.flow';

const parse = parseClockMessage;

it.each([
  'empieza la cita de Juan',
  'Ya terminé con Ana Gómez',
  'corre las de Sergio 15 minutos',
  'corre a Juan media hora',
  'adelanta la reserva de Pedro 10 min',
])('entiende "%s" como un cambio de agenda', (text) => {
  expect(captureKindOf(text)).toBe('appointment_clock');
});

it.each([
  '¿a qué hora empieza la cita de Juan?',
  'empieza el mes',
  'terminé cansado',
  'corre las ventas de hoy',
  'gasté 50 mil en domicilios',
  'vendí 2 cremas a Laura',
])('no se mete con "%s"', (text) => {
  expect(isClockCaptureStart(text)).toBe(false);
});

it('saca el nombre, los minutos y la hora', () => {
  expect(parse('empieza la cita de Juan Pérez')).toMatchObject({
    action: 'start',
    who: 'juan perez',
    many: false,
    hour: null,
  });
  expect(parse('terminé con Juan a las 3:20')).toMatchObject({
    action: 'finish',
    who: 'juan',
    hour: { hour: 3, minute: 20, meridian: null },
  });
  expect(parse('corre las de Sergio 15 minutos')).toMatchObject({
    action: 'shift',
    who: 'sergio',
    many: true,
    minutes: 15,
  });
  expect(parse('corre la cita de Ana media hora antes')).toMatchObject({
    who: 'ana',
    minutes: -30,
  });
  expect(parse('adelanta la cita de Ana una hora').minutes).toBe(-60);
  expect(parse('corre la cita de Ana a las 4 y media p.m.')).toMatchObject({
    who: 'ana',
    minutes: null,
    hour: { hour: 4, minute: 30, meridian: 'pm' },
  });
  expect(parse('corre todas las citas 20 min')).toMatchObject({
    who: null,
    many: true,
    minutes: 20,
  });
});

it('"las 3" es la más cercana, salvo que diga mañana o tarde', () => {
  const near = new Date('2026-12-28T15:40:00-05:00');
  const at = (hour: number, meridian: 'am' | 'pm' | null) =>
    resolveHour(
      '2026-12-28',
      { hour, minute: 0, meridian },
      near,
    ).toISOString();
  expect(at(3, null)).toBe('2026-12-28T20:00:00.000Z');
  expect(at(10, null)).toBe('2026-12-28T15:00:00.000Z');
  expect(at(3, 'am')).toBe('2026-12-28T08:00:00.000Z');
  expect(at(12, 'pm')).toBe('2026-12-28T17:00:00.000Z');
});
