import { accountPeriods, addMonthsDay, planCycle, toCalendarDay, toPlanDay, usedInCycle } from './plan-cycle';

describe('planCycle', () => {
  it('cuenta el mes desde el inicio del plan', () => {
    expect(planCycle('2026-10-26', '2026-10-30')).toEqual({ start: '2026-10-26', end: '2026-11-25' });
    expect(planCycle('2026-10-26', '2026-11-25')).toEqual({ start: '2026-10-26', end: '2026-11-25' });
    expect(planCycle('2026-10-26', '2026-11-26')).toEqual({ start: '2026-11-26', end: '2026-12-25' });
    expect(planCycle('2026-10-26', '2027-01-10')).toEqual({ start: '2026-12-26', end: '2027-01-25' });
  });

  it('un inicio el 31 cae al último día de los meses cortos', () => {
    expect(addMonthsDay('2026-01-31', 1)).toBe('2026-02-28');
    expect(planCycle('2026-01-31', '2026-02-27')).toEqual({ start: '2026-01-31', end: '2026-02-27' });
    expect(planCycle('2026-01-31', '2026-02-28')).toEqual({ start: '2026-02-28', end: '2026-03-30' });
  });

  it('sin inicio usa el mes calendario', () => {
    expect(planCycle(null, '2026-02-14')).toEqual({ start: '2026-02-01', end: '2026-02-28' });
  });

  it('cuenta solo las visitas del mes de plan', () => {
    const visits = ['2026-10-27', '2026-11-03', '2026-11-25', '2026-11-26'];
    expect(usedInCycle('2026-10-26', '2026-11-10', visits).used).toBe(3);
    expect(usedInCycle('2026-10-26', '2026-12-01', visits).used).toBe(1);
  });
});

describe('congelaciones', () => {
  // Plan desde el 26-oct; se congela del 5 al 14 de noviembre (10 días).
  const freeze = [{ start: '2026-11-05', end: '2026-11-14' }];

  it('el mes que tuvo la congelación dura 10 días más', () => {
    expect(planCycle('2026-10-26', '2026-11-20', freeze)).toEqual({ start: '2026-10-26', end: '2026-12-05' });
    // El siguiente arranca corrido 10 días.
    expect(planCycle('2026-10-26', '2026-12-06', freeze)).toEqual({ start: '2026-12-06', end: '2027-01-04' });
  });

  it('antes de la congelación nada cambia', () => {
    expect(planCycle('2026-10-26', '2026-11-01', freeze).start).toBe('2026-10-26');
    expect(toPlanDay('2026-11-04', freeze)).toBe('2026-11-04');
  });

  it('ida y vuelta entre calendario y tiempo de plan', () => {
    expect(toPlanDay('2026-11-15', freeze)).toBe('2026-11-05');
    expect(toCalendarDay('2026-11-05', freeze)).toBe('2026-11-15');
  });

  it('las visitas cuentan en el mes corrido', () => {
    const visits = ['2026-10-30', '2026-11-03', '2026-11-20', '2026-12-04', '2026-12-06'];
    expect(usedInCycle('2026-10-26', '2026-12-04', visits, freeze).used).toBe(4);
  });
});

describe('accountPeriods', () => {
  const ranges = (...args: Parameters<typeof accountPeriods>) =>
    accountPeriods(...args).map((p) => [p.start, p.end, p.planId]);

  it('un plan cierra el día que se eligió, no al mes', () => {
    const plan = { id: 'a', start: '2026-11-20', end: '2026-12-11' };
    expect(ranges([plan], '2026-11-20', '2026-12-26')).toEqual([
      ['2026-11-20', '2026-12-11', 'a'],
      ['2026-12-12', '2027-01-11', null],
    ]);
    expect(ranges([plan], '2026-11-20', '2026-12-11')).toHaveLength(1);
  });

  it('la renovación arranca en su propia fecha', () => {
    const plans = [
      { id: 'a', start: '2026-11-20', end: '2026-12-11' },
      { id: 'b', start: '2026-12-12', end: '2027-01-11' },
    ];
    expect(ranges(plans, '2026-11-20', '2026-12-26')).toEqual([
      ['2026-11-20', '2026-12-11', 'a'],
      ['2026-12-12', '2027-01-11', 'b'],
    ]);
  });

  it('los días sin plan llegan hasta el siguiente plan', () => {
    const plans = [
      { id: 'a', start: '2026-10-01', end: '2026-10-31' },
      { id: 'b', start: '2026-11-10', end: '2026-12-09' },
    ];
    const periods = accountPeriods(plans, '2026-10-01', '2026-11-15');
    expect(periods[1]).toEqual({ start: '2026-11-01', end: '2026-11-09', planId: null, partial: true });
    expect(periods[2]).toMatchObject({ start: '2026-11-10', end: '2026-12-09', planId: 'b' });
  });

  it('un plan de varios meses se parte por mes de plan y cierra en su fecha', () => {
    const plan = { id: 'a', start: '2026-10-26', end: '2027-01-10' };
    expect(ranges([plan], '2026-10-26', '2027-01-10')).toEqual([
      ['2026-10-26', '2026-11-25', 'a'],
      ['2026-11-26', '2026-12-25', 'a'],
      ['2026-12-26', '2027-01-10', 'a'],
    ]);
  });

  it('30 días en febrero siguen siendo un solo tramo', () => {
    const plan = { id: 'a', start: '2026-02-01', end: '2026-03-02' };
    expect(ranges([plan], '2026-02-01', '2026-03-02')).toEqual([['2026-02-01', '2026-03-02', 'a']]);
  });

  it('planes cruzados: sin huecos ni días repetidos', () => {
    const plans = [
      { id: 'a', start: '2026-10-01', end: '2026-10-31' },
      { id: 'b', start: '2026-10-28', end: '2026-11-27' },
    ];
    expect(ranges(plans, '2026-10-01', '2026-11-20')).toEqual([
      ['2026-10-01', '2026-10-31', 'a'],
      ['2026-11-01', '2026-11-27', 'b'],
    ]);
  });

  it('una congelación corre el mes del plan', () => {
    const plan = {
      id: 'a', start: '2026-10-26', end: '2026-12-05',
      freezes: [{ start: '2026-11-05', end: '2026-11-14' }],
    };
    expect(ranges([plan], '2026-10-26', '2026-12-05')).toEqual([['2026-10-26', '2026-12-05', 'a']]);
  });
});
