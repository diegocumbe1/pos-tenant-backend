-- Servicio, plan o clase "solo interno": sigue activo para cobros, clases y
-- agenda, pero no sale en el sitio público ni en la reserva online.
-- Aditiva con DEFAULT true: lo que ya existe sigue mostrándose igual.
-- Idempotente: se puede correr dos veces.

ALTER TABLE "barber_services" ADD COLUMN IF NOT EXISTS "showOnSite" BOOLEAN NOT NULL DEFAULT true;
