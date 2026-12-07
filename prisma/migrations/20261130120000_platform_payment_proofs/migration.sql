-- Comprobantes de pago recibidos por el WhatsApp de la plataforma.
CREATE TABLE "platform_payment_proofs" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "waMessageId" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "storagePath" TEXT NOT NULL,
    "caption" TEXT,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "paymentId" TEXT,
    "resolvedBy" TEXT,
    "resolvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "platform_payment_proofs_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "platform_payment_proofs_waMessageId_key" ON "platform_payment_proofs"("waMessageId");
CREATE INDEX "platform_payment_proofs_status_receivedAt_idx" ON "platform_payment_proofs"("status", "receivedAt");
CREATE INDEX "platform_payment_proofs_tenantId_idx" ON "platform_payment_proofs"("tenantId");
