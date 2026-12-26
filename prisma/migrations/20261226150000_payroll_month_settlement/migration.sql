-- Total real de un mes de nómina: el contrato da un aproximado y al pagar se
-- define cuánto fue de verdad, con su motivo (nota). Un movimiento por persona
-- y mes; no mueve plata ni crea gasto.
--
-- SEGURA PARA PRODUCCIÓN: solo añade un valor al enum. No toca ninguna fila.
-- Idempotente: IF NOT EXISTS.

ALTER TYPE "LedgerEntryType" ADD VALUE IF NOT EXISTS 'SETTLEMENT';
