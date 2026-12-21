-- Combos de restaurante (docs/PLAN_COMBOS_Y_PROMOCIONES_RESTAURANTE.md, F1).
-- Un combo es un producto más (`kind = 'COMBO'`) con sus componentes en
-- `product_combo_items`. Las líneas de la orden y de la comanda guardan una foto
-- de los componentes al venderlo, para que el inventario, la comanda y las ventas
-- viejas no dependan de que el combo siga igual.
-- Solo agrega. Idempotente: se puede correr dos veces.

ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "kind" TEXT NOT NULL DEFAULT 'ITEM';

CREATE TABLE IF NOT EXISTS "product_combo_items" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "comboProductId" TEXT NOT NULL,
    "componentProductId" TEXT NOT NULL,
    "qty" INTEGER NOT NULL,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "product_combo_items_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "product_combo_items_comboProductId_componentProductId_key"
  ON "product_combo_items"("comboProductId", "componentProductId");
CREATE INDEX IF NOT EXISTS "product_combo_items_tenantId_idx" ON "product_combo_items"("tenantId");
CREATE INDEX IF NOT EXISTS "product_combo_items_componentProductId_idx" ON "product_combo_items"("componentProductId");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'product_combo_items_comboProductId_fkey'
  ) THEN
    ALTER TABLE "product_combo_items"
      ADD CONSTRAINT "product_combo_items_comboProductId_fkey"
      FOREIGN KEY ("comboProductId") REFERENCES "products"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'product_combo_items_componentProductId_fkey'
  ) THEN
    ALTER TABLE "product_combo_items"
      ADD CONSTRAINT "product_combo_items_componentProductId_fkey"
      FOREIGN KEY ("componentProductId") REFERENCES "products"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- Foto de los componentes: [{ "productId", "name", "qty" }] por UNA unidad del combo.
ALTER TABLE "order_items" ADD COLUMN IF NOT EXISTS "comboComponents" JSONB;
ALTER TABLE "kitchen_ticket_items" ADD COLUMN IF NOT EXISTS "comboComponents" JSONB;
