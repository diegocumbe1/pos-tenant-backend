-- Vigencia y tipo del precio pactado de la suscripción. El backoffice ya los
-- pedía pero no se guardaban: el descuento quedaba permanente sin querer.
-- Aditiva e idempotente: columnas nullable; null = permanente (lo de hoy).
ALTER TABLE "subscriptions" ADD COLUMN IF NOT EXISTS "discountKind" TEXT;
ALTER TABLE "subscriptions" ADD COLUMN IF NOT EXISTS "discountStartsAt" TIMESTAMP(3);
ALTER TABLE "subscriptions" ADD COLUMN IF NOT EXISTS "discountEndsAt" TIMESTAMP(3);
