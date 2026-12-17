-- Planes de varios meses con cupo mensual: el admin decide en cada plan si las
-- sesiones se acumulan entre meses (2 meses × 8 = 16 para usar dentro de la
-- vigencia) o son estrictas por mes de plan. El cobro copia la regla al cobrar.
-- Aditiva e idempotente: default false = el comportamiento de hoy (por mes).
ALTER TABLE "barber_services" ADD COLUMN IF NOT EXISTS "sessionsAccumulate" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "barber_charges" ADD COLUMN IF NOT EXISTS "sessionsAccumulate" BOOLEAN NOT NULL DEFAULT false;
