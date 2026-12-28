import { isClockCaptureStart } from './appointment-clock-capture';
import { isExpenseCaptureStart } from './expense-capture';
import { isSaleCaptureStart } from './retail-sale-capture';

/** Qué se está intentando registrar. Null = es una consulta o una conversación. */
export function captureKindOf(
  message: string,
): 'retail_sale' | 'expense' | 'appointment_clock' | null {
  if (isClockCaptureStart(message)) return 'appointment_clock';
  if (isSaleCaptureStart(message)) return 'retail_sale';
  if (isExpenseCaptureStart(message)) return 'expense';
  return null;
}
