import { Matches } from 'class-validator';

export class MoveSaleDayDto {
  /** Día del negocio al que cuenta la venta, 'YYYY-MM-DD'. */
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'Elige un día válido' })
  day: string;
}
