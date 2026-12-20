-- Hora y tipo del cierre de caja (jornada, día, semana o rango). Solo agrega dos
-- columnas NULL: los cierres que ya existen siguen igual y su hora sale de
-- "createdAt". Idempotente: se puede correr dos veces.

ALTER TABLE "cash_closings" ADD COLUMN IF NOT EXISTS "closedAt" TIMESTAMP(3);
ALTER TABLE "cash_closings" ADD COLUMN IF NOT EXISTS "kind" TEXT;
