import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { AdminService } from '../admin/admin.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  DEMO_TTL_MS,
  DemoTemplate,
  forgetDemoTenant,
  hashIp,
  isDemoSandboxEnabled,
  isDemoTemplate,
  signDemoToken,
} from './demo-auth';
import { makeRng, SeedContext } from './seeders/seed-context';
import { seedRestaurantDemo } from './seeders/restaurant.seeder';
import {
  seedAgendaFitnessDemo,
  seedAgendaResourcesDemo,
  seedAgendaServicesDemo,
} from './seeders/agenda.seeder';
import { seedRetailDemo } from './seeders/retail.seeder';

const TEMPLATE_DEF: Record<DemoTemplate, { vertical: string; name: string; ownerName: string }> = {
  restaurant: { vertical: 'restaurant', name: 'Restaurante Demo', ownerName: 'Dueño Demo' },
  'agenda-services': { vertical: 'barber', name: 'Barbería Demo', ownerName: 'Dueño Demo' },
  'agenda-resources': { vertical: 'barber', name: 'Canchas Demo', ownerName: 'Dueño Demo' },
  'agenda-fitness': { vertical: 'barber', name: 'Gimnasio Demo', ownerName: 'Dueño Demo' },
  retail: { vertical: 'retail', name: 'Tienda Demo', ownerName: 'Dueña Demo' },
};

/** Días de historia de cada demo. Corto a propósito: cada visitante tiene la suya. */
const DEMO_HISTORY_DAYS = 14;

export interface DemoSandboxResult {
  accessToken: string;
  expiresAt: string;
  tenantId: string;
  branchId: string;
  template: DemoTemplate;
}

/**
 * Demo de la landing: un negocio sandbox por visitante, con datos de arranque,
 * que vence a las 48 h. Ver docs/PLAN_DEMO_REAL_POR_VERTICAL.md (frontend).
 */
@Injectable()
export class DemoSandboxService {
  private readonly logger = new Logger(DemoSandboxService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly admin: AdminService,
  ) {}

  private get maxActive(): number {
    return Number(process.env.DEMO_MAX_ACTIVE ?? 200);
  }

  private get maxPerIpPerDay(): number {
    return Number(process.env.DEMO_MAX_PER_IP ?? 5);
  }

  async create(templateInput: unknown, ip: string): Promise<DemoSandboxResult> {
    if (!isDemoSandboxEnabled()) throw new ServiceUnavailableException('La demo no está disponible.');
    if (!isDemoTemplate(templateInput)) throw new BadRequestException('Plantilla de demo desconocida.');
    const template = templateInput;
    const now = new Date();
    const ipHash = hashIp(ip || 'unknown');

    // Topes: no llenar la base ni dejar que un bot cree cientos de demos.
    const [active, fromIp] = await Promise.all([
      this.prisma.tenant.count({ where: { demoExpiresAt: { gt: now } } }),
      this.prisma.tenant.count({
        where: { demoIpHash: ipHash, createdAt: { gt: new Date(now.getTime() - 86_400_000) } },
      }),
    ]);
    if (active >= this.maxActive || fromIp >= this.maxPerIpPerDay) {
      throw new HttpException(
        'Ahora mismo no podemos abrir otra demo. Escríbenos por WhatsApp y te la mostramos.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const def = TEMPLATE_DEF[template];
    const vertical = await this.prisma.businessVertical.findUnique({
      where: { code: def.vertical },
      include: { plans: { where: { isActive: true, plan: { isActive: true } }, include: { plan: true } } },
    });
    if (!vertical) throw new ServiceUnavailableException(`Falta la vertical ${def.vertical} en la base.`);
    // Premium: en la demo no aparece nada bloqueado por plan.
    const plan =
      vertical.plans.find((p) => p.plan.code === 'PREMIUM')?.plan ??
      vertical.plans[0]?.plan ??
      null;

    const short = randomUUID().replace(/-/g, '').slice(0, 10);
    const tenantId = `tenant-demo-${short}`;
    const branchId = `branch-demo-${short}`;
    const ownerId = `demo-user-${short}`;
    const expiresAt = new Date(now.getTime() + DEMO_TTL_MS);

    try {
      // Sin suscripción a propósito: así ningún aviso de cobro ni el cartera del
      // super-admin la trata como un cliente.
      await this.prisma.tenant.create({
        data: {
          id: tenantId,
          name: def.name,
          plan: plan?.code ?? 'PREMIUM',
          verticalId: vertical.id,
          planId: plan?.id ?? null,
          status: 'ACTIVE',
          demoExpiresAt: expiresAt,
          demoTemplate: template,
          demoIpHash: ipHash,
          demoLastSeenAt: now,
          branches: {
            create: { id: branchId, name: 'Sede Principal', address: 'Calle Demo # 1-23, Bogotá', phone: '3000000000' },
          },
        },
      });

      await this.admin.seedSystemRolesForTenant(tenantId);
      const roles = await this.prisma.role.findMany({ where: { tenantId }, select: { id: true, code: true } });
      const roleIds = Object.fromEntries(roles.map((r) => [r.code, r.id]));
      if (!roleIds.OWNER) throw new Error('No se creó el rol OWNER');

      await this.prisma.user.create({
        data: {
          id: ownerId,
          tenantId,
          email: `demo-${short}@demo.uselynko.local`,
          name: def.ownerName,
          roleId: roleIds.OWNER,
          passwordSetAt: now,
          userBranches: { create: { branchId } },
        },
      });

      const ctx: SeedContext = {
        prisma: this.prisma,
        tenantId,
        branchId,
        ownerId,
        ownerName: def.ownerName,
        roleIds,
        days: DEMO_HISTORY_DAYS,
        now,
        rnd: makeRng(now.getTime() % 2_147_483_647),
      };
      const slug = `demo-${short}`;
      switch (template) {
        case 'restaurant':
          await seedRestaurantDemo(ctx);
          break;
        case 'agenda-services':
          await seedAgendaServicesDemo(ctx, slug);
          break;
        case 'agenda-resources':
          await seedAgendaResourcesDemo(ctx, slug);
          break;
        case 'agenda-fitness':
          await seedAgendaFitnessDemo(ctx, slug);
          break;
        case 'retail':
          await seedRetailDemo(ctx);
          break;
      }
    } catch (error) {
      // Una demo a medio sembrar no le sirve a nadie: se borra y se avisa.
      this.logger.error(`No se pudo crear la demo ${template} (${tenantId}): ${(error as Error).message}`);
      await this.deleteDemoTenant(tenantId).catch(() => undefined);
      throw new ServiceUnavailableException('No pudimos abrir la demo. Intenta de nuevo en un momento.');
    }

    const accessToken = await signDemoToken(ownerId, tenantId, expiresAt);
    this.logger.log(`Demo ${template} creada: ${tenantId} (vence ${expiresAt.toISOString()})`);
    return { accessToken, expiresAt: expiresAt.toISOString(), tenantId, branchId, template };
  }

  /**
   * Borra un negocio demo y todo lo suyo. Recorre cada tabla con "tenantId" y
   * repite hasta vaciarlas: así no hay que mantener el orden de las FKs, y se va
   * también lo que el visitante creó (eventos, logs…). Se niega con un negocio real.
   */
  async deleteDemoTenant(tenantId: string): Promise<void> {
    const tenant = await this.prisma.tenant.findUnique({ where: { id: tenantId }, select: { demoTemplate: true } });
    if (!tenant) return;
    if (!tenant.demoTemplate || !tenantId.startsWith('tenant-demo-')) {
      throw new Error(`${tenantId} no es un negocio demo: no se borra.`);
    }
    forgetDemoTenant(tenantId);

    const tables = await this.prisma.$queryRaw<{ table_name: string }[]>`
      SELECT table_name FROM information_schema.columns
      WHERE table_schema = 'public' AND column_name = 'tenantId' AND table_name <> 'tenants'`;

    for (let pass = 0; pass < 10; pass++) {
      let blocked = 0;
      for (const { table_name } of tables) {
        try {
          await this.prisma.$executeRawUnsafe(`DELETE FROM "${table_name}" WHERE "tenantId" = $1`, tenantId);
        } catch {
          blocked++; // FK: otra tabla todavía la referencia, cae en la siguiente pasada
        }
      }
      if (blocked === 0) break;
      if (pass === 9) throw new Error(`No se pudo limpiar ${tenantId}: quedan referencias cruzadas.`);
    }
    await this.prisma.$executeRawUnsafe(`DELETE FROM "tenants" WHERE "id" = $1`, tenantId);
  }

  /** Borra las demos vencidas. Devuelve cuántas borró. */
  async purgeExpired(limit = 20): Promise<number> {
    const expired = await this.prisma.tenant.findMany({
      where: { demoExpiresAt: { lt: new Date() }, demoTemplate: { not: null } },
      select: { id: true },
      orderBy: { demoExpiresAt: 'asc' },
      take: limit,
    });
    let deleted = 0;
    for (const { id } of expired) {
      try {
        await this.deleteDemoTenant(id);
        deleted++;
      } catch (error) {
        this.logger.error(`No se pudo borrar la demo ${id}: ${(error as Error).message}`);
      }
    }
    return deleted;
  }
}
