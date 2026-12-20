-- Base que queda en el cajón al cerrar caja. Solo agrega columnas NULL:
--   branches.cashBaseCOP      el valor fijo que se sugiere en cada cierre
--   cash_closings.baseCOP     lo que se dejó de verdad en ese cierre
--   money_transfers.closingId el traslado que guardó el resto
-- Idempotente: se puede correr dos veces.

ALTER TABLE "branches" ADD COLUMN IF NOT EXISTS "cashBaseCOP" INTEGER;
ALTER TABLE "cash_closings" ADD COLUMN IF NOT EXISTS "baseCOP" INTEGER;
ALTER TABLE "money_transfers" ADD COLUMN IF NOT EXISTS "closingId" TEXT;
