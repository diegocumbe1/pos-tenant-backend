import { ForbiddenException } from '@nestjs/common';
import { moveDayError, saleDayOf } from './sale-day';
import { SalesService } from './sales.service';

describe('día de una venta', () => {
  // Mesa del sábado 19 que se cobró el domingo 20 a la 1:08 p. m.
  const closedAt = new Date('2026-12-20T13:08:00-05:00');

  it('manda el día elegido; sin elegir, el del cierre', () => {
    expect(saleDayOf({ closedAt })).toBe('2026-12-20');
    expect(saleDayOf({ closedAt, businessDay: '2026-12-19' })).toBe(
      '2026-12-19',
    );
  });

  it('solo hacia atrás, hasta 7 días, y a un día que exista', () => {
    expect(moveDayError(closedAt, '2026-12-19')).toBeNull();
    expect(moveDayError(closedAt, '2026-12-20')).toBeNull();
    expect(moveDayError(closedAt, '2026-12-13')).toBeNull();
    expect(moveDayError(closedAt, '2026-12-12')).toContain('7 días');
    expect(moveDayError(closedAt, '2026-12-21')).toContain('posterior');
    expect(moveDayError(closedAt, '2026-02-30')).toContain('no existe');
  });

  it('solo el dueño la mueve', async () => {
    const service = new SalesService({} as never, {} as never);
    await expect(
      service.moveDay(
        { roleCode: 'CASHIER', isRoot: false } as never,
        'o1',
        '2026-12-19',
      ),
    ).rejects.toThrow(ForbiddenException);
  });
});
