import {
  businessDayOf,
  closingInstant,
  covers,
  editedInstant,
  movementInstant,
  noonCO,
  resolveClosingInstant,
} from './closing-window';
import { dayEndCO } from '../common/date.util';

const co = (iso: string) => new Date(`${iso}:00-05:00`);

describe('ventana del cierre', () => {
  it('la madrugada es del día anterior', () => {
    expect(businessDayOf(co('2026-12-20T01:30'))).toBe('2026-12-19');
    expect(businessDayOf(co('2026-12-20T05:00'))).toBe('2026-12-20');
  });

  it('resuelve la hora: ahora, escrita, de madrugada o fin de un día pasado', () => {
    const now = co('2026-12-20T16:00');
    expect(resolveClosingInstant('2026-12-20', undefined, now)).toEqual(now);
    expect(resolveClosingInstant('2026-12-19', undefined, now)).toEqual(
      dayEndCO('2026-12-19'),
    );
    expect(resolveClosingInstant('2026-12-19', '22:15', now)).toEqual(
      co('2026-12-19T22:15'),
    );
    expect(resolveClosingInstant('2026-12-19', '01:00', now)).toEqual(
      co('2026-12-20T01:00'),
    );
    const late = co('2026-12-20T01:10');
    expect(resolveClosingInstant('2026-12-19', undefined, late)).toEqual(late);
  });

  it('un cierre viejo usa la hora en que se creó, si fue ese día', () => {
    const day = '2026-12-19';
    const createdAt = co('2026-12-19T15:42');
    expect(closingInstant({ day, createdAt })).toEqual(createdAt);
    expect(closingInstant({ day, createdAt: co('2026-12-20T09:00') })).toEqual(
      dayEndCO(day),
    );
  });

  it('con hora compara por hora; sin hora, por día', () => {
    const closing = { day: '2026-12-19', closedAt: co('2026-12-19T09:00') };
    expect(covers(closing, co('2026-12-19T09:30'))).toBe(false);
    expect(covers(closing, noonCO('2026-12-19'))).toBe(true);
    expect(covers(closing, noonCO('2026-12-20'))).toBe(false);
  });

  const day = '2026-12-19';
  const noon = noonCO(day);
  const one = { count: 1, lastAt: co('2026-12-19T11:06') };

  it('un gasto de hoy después de cerrar queda con la hora real', () => {
    const now = co('2026-12-19T18:00');
    const opts = { closings: one, now };
    expect(movementInstant(noon, opts)).toEqual(now);
    expect(movementInstant(noon, { ...opts, beforeClosing: true })).toEqual(
      noon,
    );
    expect(movementInstant(noon, { ...opts, closings: null })).toEqual(noon);
  });

  it('uno de un día pasado corrige ese cierre, salvo que digan que fue después', () => {
    const opts = { closings: one, now: co('2026-12-20T10:00') };
    expect(movementInstant(noon, opts)).toEqual(noon);
    const after = movementInstant(noon, { ...opts, beforeClosing: false });
    expect(covers({ day, closedAt: one.lastAt }, after)).toBe(false);
    expect(businessDayOf(after)).toBe(day);
  });

  it('con varias jornadas, lo olvidado va a la última y no a la primera', () => {
    const closings = { count: 2, lastAt: co('2026-12-19T22:00') };
    const at = movementInstant(noon, {
      closings,
      beforeClosing: true,
      now: co('2026-12-19T23:00'),
    });
    expect(covers({ day, closedAt: co('2026-12-19T15:00') }, at)).toBe(false);
    expect(covers({ day, closedAt: closings.lastAt }, at)).toBe(true);
  });

  it('editar sin decir nada no mueve el gasto de cierre', () => {
    const current = co('2026-12-19T18:00');
    const opts = { closings: one, now: co('2026-12-19T20:00') };
    expect(editedInstant(noon, current, opts)).toEqual(current);
    expect(editedInstant(noon, noon, opts)).toEqual(noon);
    expect(
      editedInstant(noon, current, { ...opts, beforeClosing: true }),
    ).toEqual(noon);
    expect(
      editedInstant(noon, noon, { ...opts, beforeClosing: false }),
    ).toEqual(opts.now);
  });
});
