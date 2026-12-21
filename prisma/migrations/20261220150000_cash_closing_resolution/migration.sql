-- Confirmar la diferencia de un cierre, con nota. Solo agrega columnas NULL:
--   cash_closings.resolution*     qué se dijo del sobrante o del faltante
--   capital_movements.closingId   el aporte o retiro que nació de confirmarlo
-- Idempotente: se puede correr dos veces.

ALTER TABLE "cash_closings" ADD COLUMN IF NOT EXISTS "resolution" TEXT;
ALTER TABLE "cash_closings" ADD COLUMN IF NOT EXISTS "resolvedCOP" INTEGER;
ALTER TABLE "cash_closings" ADD COLUMN IF NOT EXISTS "resolutionNote" TEXT;
ALTER TABLE "cash_closings" ADD COLUMN IF NOT EXISTS "resolvedAt" TIMESTAMP(3);
ALTER TABLE "cash_closings" ADD COLUMN IF NOT EXISTS "resolvedById" TEXT;
ALTER TABLE "capital_movements" ADD COLUMN IF NOT EXISTS "closingId" TEXT;
