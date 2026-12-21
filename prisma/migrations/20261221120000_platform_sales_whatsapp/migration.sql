-- WhatsApp comercial de Lynko (el de "Escribir por WhatsApp" en los candados de plan).
-- Vive en la fila de configuración de mensajería para cambiarlo desde la consola
-- sin redesplegar. Aditiva e idempotente: no pisa un número ya editado.

ALTER TABLE "platform_messaging_settings" ADD COLUMN IF NOT EXISTS "salesWhatsApp" TEXT;

-- La fila única puede no existir todavía (se crea al primer GET de la consola).
INSERT INTO "platform_messaging_settings" ("id", "updatedAt")
VALUES ('singleton', CURRENT_TIMESTAMP)
ON CONFLICT ("id") DO NOTHING;

-- Valor inicial: el número que ya usa la landing. Desde aquí manda la consola.
UPDATE "platform_messaging_settings"
SET "salesWhatsApp" = '573042537532'
WHERE "id" = 'singleton' AND "salesWhatsApp" IS NULL;
