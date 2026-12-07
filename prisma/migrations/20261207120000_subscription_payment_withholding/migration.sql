-- Retenciones (retefuente, reteICA, reteIVA) que el adquirente descuenta de un
-- cobro con tarjeta. NO son costo: son anticipo de impuestos que se cruza en la
-- declaración. Bajan lo que llega al banco, no la utilidad.
-- Aditiva e idempotente: columna nullable, ningún pago existente cambia.
ALTER TABLE "subscription_payments" ADD COLUMN IF NOT EXISTS "withholdingCOP" INTEGER;
