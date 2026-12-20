-- Día al que cuenta una venta cuando el dueño la mueve (mesa del sábado que se
-- cobró el domingo). NULL = el día en que se cerró. Idempotente.

ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "businessDay" TEXT;
ALTER TYPE "OrderEventType" ADD VALUE IF NOT EXISTS 'DAY_MOVED';
