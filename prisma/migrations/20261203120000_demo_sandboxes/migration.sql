-- Demo de la landing: cada visitante recibe un negocio sandbox que vence a las 48 h.
-- Aditiva e idempotente: solo columnas nullable y un índice. Ningún negocio real cambia
-- (todas quedan en NULL).

ALTER TABLE "tenants" ADD COLUMN IF NOT EXISTS "demoExpiresAt"  TIMESTAMP(3);
ALTER TABLE "tenants" ADD COLUMN IF NOT EXISTS "demoTemplate"   TEXT;
ALTER TABLE "tenants" ADD COLUMN IF NOT EXISTS "demoIpHash"     TEXT;
ALTER TABLE "tenants" ADD COLUMN IF NOT EXISTS "demoLeadEmail"  TEXT;
ALTER TABLE "tenants" ADD COLUMN IF NOT EXISTS "demoLeadAt"     TIMESTAMP(3);
ALTER TABLE "tenants" ADD COLUMN IF NOT EXISTS "demoLastSeenAt" TIMESTAMP(3);

CREATE INDEX IF NOT EXISTS "tenants_demoExpiresAt_idx" ON "tenants"("demoExpiresAt");
