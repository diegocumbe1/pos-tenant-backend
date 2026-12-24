-- Ganancia del vendedor / bodega por venta (retail).
-- - retail_customers.commissionPct: el % de la persona. La bodega vinculada lo lee de ahí.
-- - retail_sale_commissions: lo que se gana por cada venta, congelado.
-- - retail_commission_discounts: cuánto se descontó de su deuda y en qué venta.
-- Solo agrega. Idempotente. No cambia ninguna venta existente.

ALTER TABLE "retail_customers" ADD COLUMN IF NOT EXISTS "commissionPct" DOUBLE PRECISION;

ALTER TYPE "RetailSaleEventKind" ADD VALUE IF NOT EXISTS 'COMMISSION';

CREATE TABLE IF NOT EXISTS "retail_sale_commissions" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "branchId" TEXT NOT NULL,
    "saleId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "beneficiaryName" TEXT NOT NULL,
    "baseCOP" INTEGER NOT NULL,
    "standardPct" DOUBLE PRECISION,
    "standardCOP" INTEGER NOT NULL,
    "agreedCOP" INTEGER NOT NULL,
    "note" TEXT,
    "userId" TEXT,
    "userName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "retail_sale_commissions_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "retail_commission_discounts" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "commissionId" TEXT NOT NULL,
    "saleId" TEXT NOT NULL,
    "amountCOP" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "retail_commission_discounts_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "retail_sale_commissions_saleId_key" ON "retail_sale_commissions"("saleId");
CREATE INDEX IF NOT EXISTS "retail_sale_commissions_tenantId_branchId_customerId_idx" ON "retail_sale_commissions"("tenantId", "branchId", "customerId");
CREATE INDEX IF NOT EXISTS "retail_commission_discounts_commissionId_idx" ON "retail_commission_discounts"("commissionId");
CREATE INDEX IF NOT EXISTS "retail_commission_discounts_saleId_idx" ON "retail_commission_discounts"("saleId");
CREATE INDEX IF NOT EXISTS "retail_commission_discounts_tenantId_idx" ON "retail_commission_discounts"("tenantId");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'retail_sale_commissions_saleId_fkey') THEN
    ALTER TABLE "retail_sale_commissions" ADD CONSTRAINT "retail_sale_commissions_saleId_fkey"
      FOREIGN KEY ("saleId") REFERENCES "retail_sales"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'retail_sale_commissions_customerId_fkey') THEN
    ALTER TABLE "retail_sale_commissions" ADD CONSTRAINT "retail_sale_commissions_customerId_fkey"
      FOREIGN KEY ("customerId") REFERENCES "retail_customers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'retail_commission_discounts_commissionId_fkey') THEN
    ALTER TABLE "retail_commission_discounts" ADD CONSTRAINT "retail_commission_discounts_commissionId_fkey"
      FOREIGN KEY ("commissionId") REFERENCES "retail_sale_commissions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'retail_commission_discounts_saleId_fkey') THEN
    ALTER TABLE "retail_commission_discounts" ADD CONSTRAINT "retail_commission_discounts_saleId_fkey"
      FOREIGN KEY ("saleId") REFERENCES "retail_sales"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
