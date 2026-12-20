import { addCalendarDaysCO } from '../../../common/date.util';
import { businessDayOf } from '../../../finance/closing-window';

/** Cuántos días atrás se puede mover una venta: más que eso ya no es un olvido. */
export const MAX_DAYS_BACK = 7;

/** El día al que cuenta una venta: el que eligió el dueño o el de su cierre. */
export function saleDayOf(order: {
  closedAt: Date;
  businessDay?: string | null;
}): string {
  return order.businessDay ?? businessDayOf(order.closedAt);
}

/** Por qué no se puede mover a ese día. null = sí se puede. */
export function moveDayError(closedAt: Date, day: string): string | null {
  // Un 2026-02-30 pasa el formato, pero no existe.
  if (addCalendarDaysCO(addCalendarDaysCO(day, 1), -1) !== day) {
    return 'Ese día no existe';
  }
  const own = businessDayOf(closedAt);
  if (day > own)
    return 'Una venta no se puede pasar a un día posterior al cobro';
  if (day < addCalendarDaysCO(own, -MAX_DAYS_BACK)) {
    return `Solo se puede mover hasta ${MAX_DAYS_BACK} días antes del cobro`;
  }
  return null;
}
