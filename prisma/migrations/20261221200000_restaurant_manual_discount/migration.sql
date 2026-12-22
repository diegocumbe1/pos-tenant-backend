-- Descuento manual en caja (docs/PLAN_COMBOS_Y_PROMOCIONES_RESTAURANTE.md §2.5 y §3.6, F2B).
-- - restaurant_settings: ajustes de caja del negocio. El descuento viene apagado.
-- - payment_splits: el descuento va en el pago (totalCOP sigue siendo lo cobrado neto).
-- - Evento DISCOUNT_APPLIED en el historial de la orden.
-- - Permiso restaurant:orders:discount, por defecto solo para OWNER.
-- Solo agrega. Idempotente: se puede correr dos veces.

CREATE TABLE IF NOT EXISTS "restaurant_settings" (
    "tenantId" TEXT NOT NULL,
    "manualDiscountEnabled" BOOLEAN NOT NULL DEFAULT false,
    "updatedByUserId" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "restaurant_settings_pkey" PRIMARY KEY ("tenantId")
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'restaurant_settings_tenantId_fkey') THEN
    ALTER TABLE "restaurant_settings"
      ADD CONSTRAINT "restaurant_settings_tenantId_fkey"
      FOREIGN KEY ("tenantId") REFERENCES "tenants"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

ALTER TABLE "payment_splits" ADD COLUMN IF NOT EXISTS "discountCOP" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "payment_splits" ADD COLUMN IF NOT EXISTS "discountPct" DECIMAL(5,2);
ALTER TABLE "payment_splits" ADD COLUMN IF NOT EXISTS "discountReason" TEXT;
ALTER TABLE "payment_splits" ADD COLUMN IF NOT EXISTS "discountedByUserId" TEXT;

ALTER TYPE "OrderEventType" ADD VALUE IF NOT EXISTS 'DISCOUNT_APPLIED';

INSERT INTO "permissions" ("id", "code", "resource", "action", "description")
VALUES (
  gen_random_uuid()::text,
  'restaurant:orders:discount',
  'orders',
  'discount',
  'Aplicar descuentos al cobrar'
)
ON CONFLICT ("code") DO NOTHING;

INSERT INTO "role_permissions" ("roleId", "permissionId")
SELECT r."id", p."id"
FROM "roles" r
CROSS JOIN "permissions" p
WHERE p."code" = 'restaurant:orders:discount'
  AND r."code" = 'OWNER'
ON CONFLICT ("roleId", "permissionId") DO NOTHING;
