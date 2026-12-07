-- Qué productos pagó cada abono de retail (opcional). Aditiva e idempotente.
CREATE TABLE IF NOT EXISTS "retail_sale_payment_allocations" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "saleItemId" TEXT NOT NULL,
    "amountCOP" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "retail_sale_payment_allocations_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "retail_sale_payment_allocations_paymentId_saleItemId_key"
    ON "retail_sale_payment_allocations"("paymentId", "saleItemId");
CREATE INDEX IF NOT EXISTS "retail_sale_payment_allocations_saleItemId_idx"
    ON "retail_sale_payment_allocations"("saleItemId");
CREATE INDEX IF NOT EXISTS "retail_sale_payment_allocations_tenantId_idx"
    ON "retail_sale_payment_allocations"("tenantId");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'retail_sale_payment_allocations_paymentId_fkey') THEN
    ALTER TABLE "retail_sale_payment_allocations"
      ADD CONSTRAINT "retail_sale_payment_allocations_paymentId_fkey"
      FOREIGN KEY ("paymentId") REFERENCES "retail_sale_payments"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'retail_sale_payment_allocations_saleItemId_fkey') THEN
    ALTER TABLE "retail_sale_payment_allocations"
      ADD CONSTRAINT "retail_sale_payment_allocations_saleItemId_fkey"
      FOREIGN KEY ("saleItemId") REFERENCES "retail_sale_items"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
