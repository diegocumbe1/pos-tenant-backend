-- Caso de soporte: Ruta 43 (tenant-fab841ba) — inventario no descontaba lo cobrado
-- sin pasar por cocina. Diagnóstico y arreglo del 18-dic-2026 (despliegue 11:38).
--
-- Idempotente: ids fijos + ON CONFLICT DO NOTHING. Correrlo dos veces no duplica.
-- Si el negocio no existe en la base, no inserta nada.
-- Horas en hora Colombia (-05:00).

BEGIN;

INSERT INTO "support_cases" (
  "id", "tenantId", "title", "type", "channel", "status", "priority", "area",
  "reportedBy", "reportedAt", "summary", "diagnosis", "resolution",
  "clientResponse", "rootCause", "resolvedAt", "nextFollowUpAt",
  "createdBy", "createdByName", "createdAt", "updatedAt"
)
SELECT
  'sc-ruta43-20261218-inventario',
  t."id",
  'Inventario no descuenta todo lo vendido (hamburguesas, cervezas, insumos)',
  'incident',
  'whatsapp',
  'RESOLVED',
  'urgent',
  'inventory',
  'Lisdreth',
  TIMESTAMPTZ '2026-12-18 08:00:00-05:00',
  'La clienta reporta por audios que el inventario no cuadra con el conteo físico: '
  || 'se venden 10 hamburguesas y solo descuenta 8. Afecta carne molida, chorizo, huevos de codorniz, '
  || 'salchicha ranchera, papas y cervezas (Águila, Póker). Esta semana corrigió a mano el inventario.',
  'Error de Lynko. En restaurante el stock solo se descontaba al enviar a cocina. Lo que se cobraba '
  || 'sin enviarse (venta de mostrador/llevar cobrada directo, o algo agregado después del último envío: '
  || 'cerveza, gaseosa, empaque) nunca descontaba. Semana del 14-dic: 23 de 88 unidades (26 %). '
  || 'No era receta sin vincular ni cruce entre meseros: todos los productos vendidos tienen receta y '
  || 'los movimientos de stock cuadran. Las correcciones manuales del 16-dic (5:35–6:43 pm) coinciden con '
  || 'el error: carne 650 g, Águila 4, Póker 4, ranchera 12; en codorniz el error explica 3 de las 6.',
  'Al cobrar la cuenta, ahora se descuenta del inventario todo lo que no se había enviado a cocina '
  || '(cobrar nunca se bloquea por falta de stock) y el costo de la venta queda completo. '
  || 'Con prueba automática. Desplegado en producción el 18-dic-2026 a las 11:38.',
  'Mensaje por WhatsApp firmado "Alex, el asistente de Lynko": Diego nos pasó la solicitud, nos pusimos '
  || 'a trabajar de inmediato, encontramos la causa y quedó corregido hoy 11:38. Lo vendido desde ese '
  || 'momento descuenta completo; el desfase anterior se ajusta con el próximo conteo físico.',
  'bug',
  TIMESTAMPTZ '2026-12-18 11:38:00-05:00',
  TIMESTAMPTZ '2026-12-21 10:00:00-05:00',
  NULL,
  'Diego',
  now(),
  now()
FROM "tenants" t
WHERE t."id" = 'tenant-fab841ba'
ON CONFLICT ("id") DO NOTHING;

INSERT INTO "support_case_notes" ("id", "caseId", "body", "createdByName", "createdAt")
SELECT v.id, 'sc-ruta43-20261218-inventario', v.body, 'Diego', v.at
FROM (VALUES
  ('scn-ruta43-20261218-01',
   'La clienta corrigió el inventario a mano el 16-dic entre 5:35 y 6:43 pm. Quedó registrado como '
   || 'daño (Águila, Póker) y merma (carne, codorniz, ranchera), pero en realidad eran ventas: '
   || 'los reportes de pérdidas de esa semana salen inflados.',
   TIMESTAMPTZ '2026-12-16 18:43:00-05:00'),
  ('scn-ruta43-20261218-02',
   'Diagnóstico sobre la réplica local: el stock solo bajaba en "Enviar a cocina". '
   || '110 unidades en 61 ítems cobrados sin enviarse, en aumento desde el 23-nov.',
   TIMESTAMPTZ '2026-12-18 09:30:00-05:00'),
  ('scn-ruta43-20261218-03',
   'Arreglo desplegado en producción: al cobrar se descuenta lo pendiente.',
   TIMESTAMPTZ '2026-12-18 11:38:00-05:00'),
  ('scn-ruta43-20261218-04',
   'Se le envió a la clienta el mensaje firmado por Alex.',
   TIMESTAMPTZ '2026-12-18 11:45:00-05:00'),
  ('scn-ruta43-20261218-05',
   'Pendientes: (1) confirmar en el conteo del lunes 21-dic que el inventario cuadra; '
   || '(2) ofrecer reclasificar las correcciones del 16-dic como ajuste en vez de daño/merma; '
   || '(3) la receta de Coronita apunta también a un insumo borrado (Cerveza coronita__deleted__).',
   TIMESTAMPTZ '2026-12-18 11:50:00-05:00')
) AS v(id, body, at)
WHERE EXISTS (SELECT 1 FROM "support_cases" c WHERE c."id" = 'sc-ruta43-20261218-inventario')
ON CONFLICT ("id") DO NOTHING;

-- Lo que quedó (para verlo en la salida)
SELECT c."id", c."status", c."reportedAt", c."resolvedAt",
       (SELECT count(*) FROM "support_case_notes" n WHERE n."caseId" = c."id") AS notas
FROM "support_cases" c WHERE c."id" = 'sc-ruta43-20261218-inventario';

COMMIT;
