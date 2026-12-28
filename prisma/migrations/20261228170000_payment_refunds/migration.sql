-- Pago anulado porque se le devolvió la plata al cliente. Solo agrega columnas NULL:
--   refundedAt    cuándo salió la plata: ese día baja la caja, no el día del pago
--   refundMethod  con qué se devolvió (CASH | TRANSFER)
-- Idempotente: se puede correr dos veces.

ALTER TABLE "retail_sale_payments" ADD COLUMN IF NOT EXISTS "refundedAt" TIMESTAMP(3);
ALTER TABLE "retail_sale_payments" ADD COLUMN IF NOT EXISTS "refundMethod" TEXT;
ALTER TABLE "barber_payments" ADD COLUMN IF NOT EXISTS "refundedAt" TIMESTAMP(3);
ALTER TABLE "barber_payments" ADD COLUMN IF NOT EXISTS "refundMethod" TEXT;
