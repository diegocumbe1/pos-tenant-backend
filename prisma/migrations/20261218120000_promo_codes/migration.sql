-- Códigos de descuento de campaña (p. ej. ALEX60) y sus usos por cuenta.
-- Aditiva e idempotente: dos tablas nuevas, no toca ninguna existente.

CREATE TABLE IF NOT EXISTS "promo_codes" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "description" TEXT,
    "campaign" TEXT,
    "percentBps" INTEGER NOT NULL,
    "newCustomersOnly" BOOLEAN NOT NULL DEFAULT true,
    "termMonths" INTEGER[] DEFAULT ARRAY[]::INTEGER[],
    "plans" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "verticals" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "validFrom" TIMESTAMP(3),
    "validUntil" TIMESTAMP(3),
    "maxRedemptions" INTEGER,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "promo_codes_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "promo_codes_code_key" ON "promo_codes"("code");

CREATE TABLE IF NOT EXISTS "promo_redemptions" (
    "id" TEXT NOT NULL,
    "promoCodeId" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "chargeId" TEXT,
    "paymentId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'reserved',
    "listAmount" INTEGER NOT NULL,
    "baseAmount" INTEGER NOT NULL,
    "discountAmount" INTEGER NOT NULL,
    "amount" INTEGER NOT NULL,
    "createdBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "redeemedAt" TIMESTAMP(3),
    CONSTRAINT "promo_redemptions_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "promo_redemptions_chargeId_key" ON "promo_redemptions"("chargeId");
CREATE UNIQUE INDEX IF NOT EXISTS "promo_redemptions_promoCodeId_tenantId_key" ON "promo_redemptions"("promoCodeId", "tenantId");
CREATE INDEX IF NOT EXISTS "promo_redemptions_tenantId_idx" ON "promo_redemptions"("tenantId");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'promo_redemptions_promoCodeId_fkey'
  ) THEN
    ALTER TABLE "promo_redemptions"
      ADD CONSTRAINT "promo_redemptions_promoCodeId_fkey"
      FOREIGN KEY ("promoCodeId") REFERENCES "promo_codes"("id")
      ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END $$;
