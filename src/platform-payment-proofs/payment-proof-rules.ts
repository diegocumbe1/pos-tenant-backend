import { addCalendarDaysCO } from '../common/date.util';
import { billingDatesOf } from '../platform/alerts/billing-alert-rules';

/** Una foto que llega más de una semana antes del vencimiento casi nunca es un pago. */
export const PROOF_WINDOW_DAYS = 7;

/** Lo único que se guarda como posible comprobante: fotos y PDF. */
export function isProofMime(mime: string | null | undefined): boolean {
  if (!mime) return false;
  const base = mime.split(';')[0].trim().toLowerCase();
  return base.startsWith('image/') || base === 'application/pdf';
}

export interface ProofSubscription {
  status: string;
  billingCycle: string;
  trialEndsAt: Date | null;
  nextPaymentDueAt: Date | null;
  currentPeriodEnd: Date;
  graceEndsAt: Date | null;
}

/**
 * ¿Esta cuenta tiene un cobro cerca? Vencida, suspendida o a 7 días o menos del
 * vencimiento. Cancelada nunca: ahí no hay nada que cobrar.
 */
export function hasChargeNear(today: string, sub: ProofSubscription): boolean {
  if (sub.status === 'CANCELED') return false;
  if (sub.status === 'PAST_DUE' || sub.status === 'SUSPENDED') return true;
  const { dueDay } = billingDatesOf(sub);
  return today >= addCalendarDaysCO(dueDay, -PROOF_WINDOW_DAYS);
}

/** Suma meses a un día 'YYYY-MM-DD'. El 31 de enero + 1 mes = 28/29 de febrero. */
export function addMonthsDay(day: string, months: number): string {
  const [y, m, d] = day.split('-').map(Number);
  const target = new Date(Date.UTC(y, m - 1 + months, 1));
  const lastDay = new Date(
    Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0),
  ).getUTCDate();
  target.setUTCDate(Math.min(d, lastDay));
  return target.toISOString().slice(0, 10);
}

/**
 * Periodo que cubre el pago: sigue desde el vencimiento, para que quien paga
 * antes no pierda días. Si ya pasó la gracia (o está suspendida) arranca hoy:
 * no se cobra el tiempo en que no tuvo servicio.
 */
export function suggestedPeriod(
  today: string,
  sub: ProofSubscription,
): { periodStart: string; periodEnd: string } {
  const { dueDay, graceDay } = billingDatesOf(sub);
  const lapsed = sub.status === 'SUSPENDED' || today > graceDay;
  const periodStart = lapsed ? today : dueDay;
  return { periodStart, periodEnd: addMonthsDay(periodStart, 1) };
}

/**
 * Por qué no se puede confirmar con un toque. Son los casos donde el monto o el
 * periodo no salen de una regla simple: esos se registran desde la ficha.
 */
export function quickConfirmBlockers(input: {
  billingCycle: string;
  inCombo: boolean;
  openInstallmentPlan: boolean;
}): string[] {
  const blockers: string[] = [];
  if (input.inCombo) {
    blockers.push('Se cobra en combo: regístralo desde la ficha del combo.');
  }
  if (input.openInstallmentPlan) {
    blockers.push('Tiene un plan en cuotas abierto: regístralo desde la ficha.');
  }
  if (input.billingCycle !== 'monthly') {
    blockers.push('No es mensual: regístralo desde la ficha.');
  }
  return blockers;
}
