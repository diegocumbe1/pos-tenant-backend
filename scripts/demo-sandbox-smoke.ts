import { config } from 'dotenv';
config({ path: '.env.local', override: true });
config({ path: '.env' });
process.env.DEMO_SANDBOX_ENABLED = 'true';
process.env.DEMO_JWT_SECRET ??= 'local-smoke-secret-local-smoke-secret-0123';
process.env.DEMO_MAX_PER_IP = '50';

import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { PrismaModule } from '../src/prisma/prisma.module';
import { SupabaseModule } from '../src/supabase/supabase.module';
import { DemoSandboxService } from '../src/demo/demo-sandbox.service';
import { AdminService } from '../src/admin/admin.service';
import { verifyDemoToken } from '../src/demo/demo-auth';
import { PrismaService } from '../src/prisma/prisma.service';

/**
 * Prueba local del sandbox de demo: crea una demo de cada plantilla, mide el
 * tiempo, cuenta filas, verifica el token y la borra. SOLO base local.
 *   npx ts-node scripts/demo-sandbox-smoke.ts [--keep]
 */
@Module({
  imports: [ConfigModule.forRoot({ isGlobal: true }), PrismaModule, SupabaseModule],
  providers: [AdminService, DemoSandboxService],
})
class SmokeModule {}

async function main() {
  const host = new URL(process.env.DATABASE_URL ?? '').hostname;
  if (!['localhost', '127.0.0.1'].includes(host)) throw new Error(`DATABASE_URL no es local (${host}).`);
  const app = await NestFactory.createApplicationContext(SmokeModule, { logger: ['error', 'warn'] });
  const svc = app.get(DemoSandboxService);
  const prisma = app.get(PrismaService);
  const keep = process.argv.includes('--keep');
  for (const template of ['restaurant', 'agenda-services', 'agenda-resources', 'agenda-fitness', 'retail']) {
    const t0 = Date.now();
    const res = await svc.create(template, '127.0.0.1');
    const ms = Date.now() - t0;
    const tok = await verifyDemoToken(res.accessToken);
    const counts = await prisma.$queryRawUnsafe<{ table_name: string; n: number }[]>(
      `SELECT 'x' table_name, 0 n`,
    );
    void counts;
    const [orders, appts, sales, sessions, users] = await Promise.all([
      prisma.order.count({ where: { tenantId: res.tenantId } }),
      prisma.barberAppointment.count({ where: { tenantId: res.tenantId } }),
      prisma.retailSale.count({ where: { tenantId: res.tenantId } }),
      prisma.barberClassSession.count({ where: { tenantId: res.tenantId } }),
      prisma.user.count({ where: { tenantId: res.tenantId } }),
    ]);
    console.log(`${template.padEnd(17)} ${String(ms).padStart(5)} ms  token.sub=${tok.sub === `demo-user-${res.tenantId.slice(12)}`}  órdenes=${orders} citas=${appts} ventas=${sales} sesiones=${sessions} usuarios=${users}`);
    if (!keep) {
      const d0 = Date.now();
      await svc.deleteDemoTenant(res.tenantId);
      const left = await prisma.tenant.count({ where: { id: res.tenantId } });
      console.log(`${''.padEnd(17)} borrado en ${Date.now() - d0} ms, quedan ${left}`);
    } else {
      console.log(`${''.padEnd(17)} conservado: ${res.tenantId}\n  TOKEN ${res.accessToken}`);
    }
  }
  await app.close();
}
main().catch((e) => { console.error('✗', e); process.exitCode = 1; });
