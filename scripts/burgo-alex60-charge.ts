/**
 * Bono ALEX60 para BURGO (tenant-7a82e7ee): 60 % en su primer mes pagado.
 *
 * QUÉ HACE
 * --------
 *   1. Crea el código ALEX60 si no existe: 60 %, solo clientes nuevos, solo
 *      cobro de 1 mes, se puede EMITIR hasta el 31-dic-2026 (el pago puede
 *      llegar después). Si ya existe, lo usa tal cual (no lo edita).
 *   2. Emite la cuenta de cobro de Burgo por Bre-B/transferencia (sin Wompi)
 *      del periodo 16-ene-2027 → 16-feb-2027 (el mes que sigue a su prueba),
 *      con el código aplicado: lista $69.500, −60 %, total $27.800.
 *
 * Usa la MISMA lógica del backend (ChargesService.create + PromoCodesService):
 * el servidor calcula el monto desde la tabla de precios y reserva el código
 * en la misma transacción. El script no escribe montos a mano.
 *
 * Idempotente: si Burgo ya tiene una cuenta de cobro viva con ALEX60, no crea
 * otra; solo muestra la que hay.
 *
 * Después: superadmin → Burgo → Mensajes → "Recordatorio de pago". El mensaje
 * toma esta cuenta de cobro: valor $27.800, el descuento y el enlace /cobro/…
 * Cuando pague: Pagos → la cuenta de cobro → "Registrar pago".
 *
 *   npx ts-node scripts/burgo-alex60-charge.ts --local              (vista previa, local)
 *   npx ts-node scripts/burgo-alex60-charge.ts --local --apply      (escribe en local)
 *   npx ts-node scripts/burgo-alex60-charge.ts                      (vista previa, PROD)
 *   npx ts-node scripts/burgo-alex60-charge.ts --apply --prod       (escribe en PROD)
 */
import { config as loadEnv } from 'dotenv';
if (process.argv.includes('--local')) {
  loadEnv({ path: '.env.local', override: true });
} else {
  loadEnv({ path: '.env' });
}

import { PrismaClient } from '@prisma/client';
import { PrismaService } from '../src/prisma/prisma.service';
import { PlanPricingService } from '../src/platform/pricing/plan-pricing.service';
import { PromoCodesService } from '../src/platform-gateway/promo-codes/promo-codes.service';
import { ChargesService } from '../src/platform-gateway/services/charges.service';
import { calendarDayCO } from '../src/common/date.util';

const TENANT_ID = 'tenant-7a82e7ee';
const CODE = 'ALEX60';
const PROMO = {
  code: CODE,
  percent: 60,
  description: 'Reel de Instagram: 60 % de descuento en el primer mes',
  campaign: 'Instagram · reel Alex',
  newCustomersOnly: true,
  termMonths: [1],
  validUntil: '2026-12-31',
};

const APPLY = process.argv.includes('--apply');
const ALLOW_PROD = process.argv.includes('--prod');
const DB_URL = process.env.DIRECT_URL || process.env.DATABASE_URL || '';
const DB_HOST =
  DB_URL.replace(/^.*@/, '').replace(/[/?].*$/, '') || '(desconocido)';
const IS_LOCAL = /^(localhost|127\.0\.0\.1|host\.docker\.internal)(:|$)/.test(
  DB_HOST,
);
if (APPLY && !IS_LOCAL && !ALLOW_PROD) {
  console.error(
    `\n✗ Cancelado: ibas a ESCRIBIR en ${DB_HOST}, que no es local.\n` +
      `  Añade --prod de forma deliberada si de verdad es producción.\n`,
  );
  process.exit(1);
}

const cop = (n: number) => `$${n.toLocaleString('es-CO')}`;

/** 'YYYY-MM-DD' + N meses, igual que el formulario de cuentas de cobro. */
function addMonths(day: string, months: number): string {
  const [y, m, d] = day.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1 + months, d));
  return date.toISOString().slice(0, 10);
}

async function main() {
  const client = new PrismaClient({ datasourceUrl: DB_URL });
  // Los servicios solo usan las consultas de Prisma: el cliente plano sirve.
  const prisma = client as unknown as PrismaService;
  const pricing = new PlanPricingService(prisma);
  const promos = new PromoCodesService(prisma);
  // Para una cuenta de cobro MANUAL, `create` no toca Wompi, ajustes de
  // pasarela, tarifas, combos ni PlatformService: no hacen falta.
  const charges = new ChargesService(
    prisma,
    null as never,
    null as never,
    null as never,
    pricing,
    null as never,
    null as never,
    promos,
  );

  console.log(`\nBase: ${DB_HOST}${IS_LOCAL ? ' (local)' : ' (PRODUCCIÓN)'}`);
  console.log(APPLY ? 'Modo: ESCRIBE\n' : 'Modo: vista previa (no escribe)\n');

  try {
    const tenant = await client.tenant.findUnique({
      where: { id: TENANT_ID },
      include: { subscription: true },
    });
    if (!tenant) throw new Error(`No existe ${TENANT_ID} en esta base.`);
    if (!/burgo/i.test(tenant.name)) {
      throw new Error(`${TENANT_ID} es "${tenant.name}", no Burgo.`);
    }
    const sub = tenant.subscription;
    if (!sub) throw new Error('Burgo no tiene suscripción.');
    const due = sub.nextPaymentDueAt ?? sub.currentPeriodEnd;
    const periodStart = calendarDayCO(due);
    const periodEnd = addMonths(periodStart, 1);
    console.log(
      `Negocio: ${tenant.name} · plan ${tenant.plan} · ${sub.status} · vence ${periodStart}`,
    );

    // 1. Código
    let promo = await client.promoCode.findUnique({ where: { code: CODE } });
    if (promo) {
      console.log(
        `Código ${CODE}: ya existe (${promo.percentBps / 100} %, ${promo.active ? 'activo' : 'PAUSADO'}).`,
      );
    } else if (APPLY) {
      const admin = await client.user.findFirst({
        where: { isPlatformAdmin: true, NOT: { email: { startsWith: 'noreply' } } },
        orderBy: { createdAt: 'asc' },
        select: { id: true },
      });
      promo = await promos.create(PROMO, admin?.id ?? 'script');
      console.log(`Código ${CODE}: creado (60 %, emitir hasta 31-dic-2026).`);
    } else {
      console.log(`Código ${CODE}: no existe; se creará con --apply.`);
    }

    // 2. ¿Ya hay una cuenta de cobro viva con el código?
    const held = promo
      ? await client.promoRedemption.findUnique({
          where: {
            promoCodeId_tenantId: { promoCodeId: promo.id, tenantId: TENANT_ID },
          },
        })
      : null;
    const existing = held?.chargeId
      ? await client.subscriptionCharge.findUnique({
          where: { id: held.chargeId },
        })
      : null;
    if (existing && ['pending', 'failed', 'paid'].includes(existing.status)) {
      console.log(
        `\nYa existe la cuenta de cobro (${existing.status}): ${cop(existing.amount)} · ` +
          `${calendarDayCO(existing.periodStart)} → ${calendarDayCO(existing.periodEnd)}\n` +
          `  ${existing.discountReason}\n  /cobro/${existing.publicToken}\nNo se crea otra.`,
      );
      return;
    }

    if (!promo) {
      const quote = await charges.quote(TENANT_ID, 1);
      console.log(
        `\nVista previa: lista ${cop(quote.listAmount)}, tabla ${cop(quote.amount)}, ` +
          `con 60 % ≈ ${cop(quote.amount - Math.round(quote.amount * 0.6))} · ${periodStart} → ${periodEnd}`,
      );
      return;
    }

    // Valida el código contra la cuenta (lanza con el motivo si no aplica).
    const preview = await charges.previewPromo(TENANT_ID, CODE, 1);
    console.log(
      `\nCuenta de cobro: lista ${cop(preview.listAmount)} − ${cop(preview.promoDiscount)} = ${cop(preview.amount)}\n` +
        `  Motivo: ${preview.discountReason}\n  Periodo: ${periodStart} → ${periodEnd} · Bre-B/transferencia`,
    );
    if (!APPLY) {
      console.log('\nVista previa. Corre con --apply para emitirla.');
      return;
    }

    const actor = await client.user.findFirst({
      where: { isPlatformAdmin: true, NOT: { email: { startsWith: 'noreply' } } },
      orderBy: { createdAt: 'asc' },
      select: { id: true },
    });
    const charge = await charges.create(
      TENANT_ID,
      {
        amount: preview.amount,
        listAmount: preview.listAmount,
        termMonths: 1,
        periodStart,
        periodEnd,
        provider: 'manual',
        promoCode: CODE,
      },
      actor?.id ?? 'script',
    );
    const baseUrl = (process.env.PUBLIC_APP_URL || 'https://uselynko.com').replace(/\/$/, '');
    console.log(
      `\n✓ Emitida: ${cop(charge.amount)} (descuento ${cop(charge.discountAmount)})\n` +
        `  ${baseUrl}/cobro/${charge.publicToken}`,
    );
  } finally {
    await client.$disconnect();
  }
}

main().catch((err: unknown) => {
  console.error(`\n✗ ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
