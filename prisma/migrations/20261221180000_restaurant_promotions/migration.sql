-- Promociones de restaurante (docs/PLAN_COMBOS_Y_PROMOCIONES_RESTAURANTE.md, F2).
-- Una promoción baja el precio de productos, combos o categorías mientras está
-- vigente (rango de fechas y, en Premium, días de la semana). Cuando dos se
-- cruzan, el dueño decide al guardar qué se cobra (`promotion_conflicts`).
-- Cada línea vendida guarda el precio normal y la promoción que aplicó.
-- Solo agrega. Idempotente: se puede correr dos veces.

CREATE TABLE IF NOT EXISTS "promotions" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "branchId" TEXT,
    "name" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "discountType" TEXT NOT NULL,
    "discountValue" INTEGER NOT NULL,
    "startsOn" TEXT,
    "endsOn" TEXT,
    "weekdays" INTEGER[] NOT NULL DEFAULT ARRAY[]::INTEGER[],
    "timeFrom" TEXT,
    "timeTo" TEXT,
    "createdByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "promotions_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "promotion_targets" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "promotionId" TEXT NOT NULL,
    "productId" TEXT,
    "categoryId" TEXT,

    CONSTRAINT "promotion_targets_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "promotion_conflicts" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "promotionAId" TEXT NOT NULL,
    "promotionBId" TEXT NOT NULL,
    "resolution" TEXT NOT NULL,
    "decidedByUserId" TEXT,
    "decidedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "promotion_conflicts_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "promotions_tenantId_deletedAt_idx" ON "promotions"("tenantId", "deletedAt");
CREATE INDEX IF NOT EXISTS "promotion_targets_promotionId_idx" ON "promotion_targets"("promotionId");
CREATE INDEX IF NOT EXISTS "promotion_targets_tenantId_idx" ON "promotion_targets"("tenantId");
CREATE UNIQUE INDEX IF NOT EXISTS "promotion_conflicts_promotionAId_promotionBId_key"
  ON "promotion_conflicts"("promotionAId", "promotionBId");
CREATE INDEX IF NOT EXISTS "promotion_conflicts_tenantId_idx" ON "promotion_conflicts"("tenantId");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'promotion_targets_promotionId_fkey') THEN
    ALTER TABLE "promotion_targets"
      ADD CONSTRAINT "promotion_targets_promotionId_fkey"
      FOREIGN KEY ("promotionId") REFERENCES "promotions"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'promotion_conflicts_promotionAId_fkey') THEN
    ALTER TABLE "promotion_conflicts"
      ADD CONSTRAINT "promotion_conflicts_promotionAId_fkey"
      FOREIGN KEY ("promotionAId") REFERENCES "promotions"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'promotion_conflicts_promotionBId_fkey') THEN
    ALTER TABLE "promotion_conflicts"
      ADD CONSTRAINT "promotion_conflicts_promotionBId_fkey"
      FOREIGN KEY ("promotionBId") REFERENCES "promotions"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- Foto en la línea vendida: precio normal y promoción(es) que aplicaron.
ALTER TABLE "order_items" ADD COLUMN IF NOT EXISTS "listPriceCOP" INTEGER;
ALTER TABLE "order_items" ADD COLUMN IF NOT EXISTS "promotionId" TEXT;
ALTER TABLE "order_items" ADD COLUMN IF NOT EXISTS "promotionName" TEXT;
