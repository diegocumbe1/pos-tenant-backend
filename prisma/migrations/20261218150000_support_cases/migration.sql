-- Historial de soporte por negocio (super-admin). Solo agrega: dos tablas nuevas,
-- sus índices y la FK nota → caso. Idempotente: se puede correr dos veces.

CREATE TABLE IF NOT EXISTS "support_cases" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "type" TEXT NOT NULL DEFAULT 'incident',
    "channel" TEXT NOT NULL DEFAULT 'whatsapp',
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "priority" TEXT NOT NULL DEFAULT 'normal',
    "area" TEXT,
    "reportedBy" TEXT,
    "reportedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "summary" TEXT,
    "diagnosis" TEXT,
    "resolution" TEXT,
    "clientResponse" TEXT,
    "rootCause" TEXT,
    "resolvedAt" TIMESTAMP(3),
    "nextFollowUpAt" TIMESTAMP(3),
    "createdBy" TEXT,
    "createdByName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "support_cases_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "support_case_notes" (
    "id" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "createdBy" TEXT,
    "createdByName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "support_case_notes_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "support_cases_tenantId_reportedAt_idx" ON "support_cases"("tenantId", "reportedAt");
CREATE INDEX IF NOT EXISTS "support_cases_status_idx" ON "support_cases"("status");
CREATE INDEX IF NOT EXISTS "support_case_notes_caseId_createdAt_idx" ON "support_case_notes"("caseId", "createdAt");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'support_case_notes_caseId_fkey'
  ) THEN
    ALTER TABLE "support_case_notes"
      ADD CONSTRAINT "support_case_notes_caseId_fkey"
      FOREIGN KEY ("caseId") REFERENCES "support_cases"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
