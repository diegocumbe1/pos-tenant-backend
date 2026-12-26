-- La agenda sigue la hora real: a qué hora EMPEZÓ y TERMINÓ de verdad una cita.
-- `scheduledAt`/`scheduledEnd` siguen siendo el espacio que ocupa (se corren a
-- la hora real al empezar o terminar); la hora agendada original queda en el
-- histórico (eventos STARTED / RESCHEDULED).
-- Aditiva: columnas NULL sin default y dos valores nuevos de enum. Las citas
-- viejas quedan en NULL y todo lo existente sigue leyendo scheduledAt/servedAt.
-- Idempotente: se puede correr dos veces.

ALTER TABLE "barber_appointments" ADD COLUMN IF NOT EXISTS "startedAt" TIMESTAMP(3);
ALTER TABLE "barber_appointments" ADD COLUMN IF NOT EXISTS "endedAt" TIMESTAMP(3);

ALTER TYPE "BarberAppointmentEventKind" ADD VALUE IF NOT EXISTS 'STARTED';
ALTER TYPE "BarberAppointmentEventKind" ADD VALUE IF NOT EXISTS 'RESCHEDULED';
