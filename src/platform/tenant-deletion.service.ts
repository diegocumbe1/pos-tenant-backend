import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { forgetDemoTenant } from '../demo/demo-auth';
import { WhatsAppSessionManager } from '../whatsapp/whatsapp-session.manager';

/** Algo que impide borrar el negocio hasta que el super-admin lo resuelva. */
export interface TenantDeletionBlocker {
  code: 'ACTIVE' | 'PLATFORM_ADMIN' | 'SHARED_USERS' | 'BILLING_GROUP';
  message: string;
}

export interface TenantDeletionPreview {
  tenantId: string;
  name: string;
  status: string;
  /** Lo que hay que escribir para confirmar (el slug que se ve en el encabezado). */
  confirmText: string;
  counts: {
    users: number;
    branches: number;
    customers: number;
    catalog: number;
    sales: number;
    appointments: number;
    expenses: number;
  };
  /** Pagos de suscripción registrados: salen de Finanzas de la plataforma. */
  payments: { count: number; totals: { currency: string; amount: number }[] };
  /** Filas en todas las tablas del negocio (lo que se va a borrar). */
  totalRows: number;
  userEmails: string[];
  blockers: TenantDeletionBlocker[];
}

export interface DeleteTenantInput {
  confirmText: string;
  reason: string;
  acknowledgePayments?: boolean;
}

const MAX_PASSES = 12;

/**
 * Tablas con "tenantId" que se conservan a propósito. assistant_query_log es la
 * telemetría de "Qué preguntan": append-only por trigger (ver migración
 * 20260918120000), sin FK a tenants y nadie la cruza con tenants.
 */
const KEEP_TABLES = new Set(['assistant_query_log']);

/**
 * Borrado definitivo de un negocio desde la consola super-admin.
 *
 * Recorre cada tabla con "tenantId" y repite hasta vaciarlas (mismo método que
 * las demos de 48 h, ver DemoSandboxService): así no hay que mantener a mano el
 * orden de las FKs, y las tablas hijas sin tenantId (order_items, public_site_*,
 * role_permissions…) se van en cascada con su padre. A diferencia de las demos,
 * todo corre en UNA transacción con savepoints: si algo queda trabado, no se
 * borra nada.
 *
 * No se borra: platform_audit_logs (queda el rastro del borrado), la telemetría
 * append-only de KEEP_TABLES, ni los archivos en Storage (desde local el bucket
 * es el de producción).
 */
@Injectable()
export class TenantDeletionService {
  private readonly logger = new Logger(TenantDeletionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly moduleRef: ModuleRef,
  ) {}

  async preview(tenantId: string): Promise<TenantDeletionPreview> {
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: {
        id: true,
        name: true,
        status: true,
        billingGroupId: true,
      },
    });
    if (!tenant) throw new NotFoundException(`Tenant ${tenantId} not found`);

    const where = { tenantId };
    const [
      users,
      branches,
      barberCustomers,
      retailCustomers,
      products,
      retailProducts,
      barberServices,
      orders,
      retailSales,
      appointments,
      expenses,
      payments,
      primaryOfGroup,
    ] = await Promise.all([
      this.prisma.user.findMany({
        where,
        select: {
          id: true,
          email: true,
          isPlatformAdmin: true,
          role: { select: { code: true } },
        },
      }),
      this.prisma.branch.count({ where }),
      this.prisma.barberCustomer.count({ where }),
      this.prisma.retailCustomer.count({ where }),
      this.prisma.product.count({ where }),
      this.prisma.retailProduct.count({ where }),
      this.prisma.barberService.count({ where }),
      this.prisma.order.count({ where }),
      this.prisma.retailSale.count({ where }),
      this.prisma.barberAppointment.count({ where }),
      this.prisma.expense.count({ where }),
      this.prisma.subscriptionPayment.groupBy({
        by: ['currency'],
        where: { tenantId, countsAsRevenue: true },
        _count: { _all: true },
        _sum: { amount: true },
      }),
      this.prisma.billingGroup.count({ where: { primaryTenantId: tenantId } }),
    ]);

    const userIds = users.map((u) => u.id);
    const sharedMemberships = userIds.length
      ? await this.prisma.userTenantMembership.findMany({
          where: { userId: { in: userIds }, tenantId: { not: tenantId } },
          select: { user: { select: { email: true } }, tenantId: true },
        })
      : [];

    const blockers: TenantDeletionBlocker[] = [];
    if (tenant.status === 'ACTIVE') {
      blockers.push({
        code: 'ACTIVE',
        message:
          'La cuenta está activa. Suspéndela o cancélala antes de borrarla.',
      });
    }
    const admins = users.filter(
      (u) => u.isPlatformAdmin || u.role?.code === 'ROOT',
    );
    if (admins.length) {
      blockers.push({
        code: 'PLATFORM_ADMIN',
        message: `Aquí vive un usuario super-admin (${admins.map((u) => u.email).join(', ')}). Borrar el negocio te dejaría sin acceso.`,
      });
    }
    if (sharedMemberships.length) {
      const emails = [...new Set(sharedMemberships.map((m) => m.user.email))];
      blockers.push({
        code: 'SHARED_USERS',
        message: `Estos usuarios también entran a otro negocio y lo perderían: ${emails.join(', ')}. Quítales ese acceso primero.`,
      });
    }
    if (tenant.billingGroupId || primaryOfGroup > 0) {
      blockers.push({
        code: 'BILLING_GROUP',
        message:
          'El negocio está en un combo de cobro. Sácalo del combo antes de borrarlo.',
      });
    }

    return {
      tenantId: tenant.id,
      name: tenant.name,
      status: tenant.status,
      confirmText: confirmTextFor(tenant.name, tenant.id),
      counts: {
        users: users.length,
        branches,
        customers: barberCustomers + retailCustomers,
        catalog: products + retailProducts + barberServices,
        sales: orders + retailSales,
        appointments,
        expenses,
      },
      payments: {
        count: payments.reduce((sum, p) => sum + p._count._all, 0),
        totals: payments.map((p) => ({
          currency: p.currency,
          amount: p._sum.amount ?? 0,
        })),
      },
      totalRows: await this.countRows(tenantId),
      userEmails: users.map((u) => u.email),
      blockers,
    };
  }

  async delete(
    tenantId: string,
    input: DeleteTenantInput,
    actorUserId: string,
  ): Promise<{ deleted: true; tenantId: string; rows: number }> {
    const preview = await this.preview(tenantId);

    // Segunda validación, del lado del servidor: el front no decide.
    if (input.confirmText.trim() !== preview.confirmText) {
      throw new BadRequestException(
        `Para confirmar escribe exactamente "${preview.confirmText}".`,
      );
    }
    if (preview.blockers.length) {
      throw new ConflictException(
        preview.blockers.map((b) => b.message).join(' '),
      );
    }
    if (preview.payments.count > 0 && !input.acknowledgePayments) {
      throw new BadRequestException(
        `El negocio tiene ${preview.payments.count} pago(s) registrados. Confirma que también salen de Finanzas.`,
      );
    }
    // Que nada siga escribiendo a nombre del negocio mientras se borra.
    await this.releaseWhatsApp(tenantId);

    // Solo las tablas con filas: en prod (pgbouncer remoto) cada viaje cuesta.
    const withRows = (await this.rowsByTable(tenantId)).filter(
      (t) => t.n > 0 && !KEEP_TABLES.has(t.table),
    );

    const rows = await this.prisma.$transaction(
      async (tx) => {
        let deleted = 0;
        // Punteros sueltos sin FK que quedarían apuntando a la nada.
        await tx.$executeRawUnsafe(
          `UPDATE "catalogs" SET "convertedTenantId" = NULL WHERE "convertedTenantId" = $1`,
          tenantId,
        );

        let pending = withRows.map((t) => t.table);
        for (let pass = 0; pass < MAX_PASSES && pending.length; pass++) {
          const blocked: string[] = [];
          for (const table of pending) {
            await tx.$executeRawUnsafe('SAVEPOINT tenant_del');
            try {
              deleted += await tx.$executeRawUnsafe(
                `DELETE FROM "${table}" WHERE "tenantId" = $1`,
                tenantId,
              );
              await tx.$executeRawUnsafe('RELEASE SAVEPOINT tenant_del');
            } catch {
              // FK: otra tabla todavía la referencia; cae en la siguiente pasada.
              await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT tenant_del');
              blocked.push(table);
            }
          }
          pending = blocked;
        }
        if (pending.length) {
          throw new ConflictException(
            `No se pudo borrar: quedan referencias cruzadas en ${pending.join(', ')}. No se borró nada.`,
          );
        }
        deleted += await tx.$executeRawUnsafe(
          `DELETE FROM "tenants" WHERE "id" = $1`,
          tenantId,
        );
        return deleted;
      },
      { maxWait: 10_000, timeout: 180_000 },
    );

    forgetDemoTenant(tenantId);

    // El rastro queda aunque el negocio ya no exista.
    await this.prisma.platformAuditLog
      .create({
        data: {
          actorUserId,
          action: 'tenant.delete',
          targetType: 'tenant',
          targetId: tenantId,
          before: JSON.parse(
            JSON.stringify({
              name: preview.name,
              status: preview.status,
              counts: preview.counts,
              payments: preview.payments,
              totalRows: preview.totalRows,
              userEmails: preview.userEmails,
            }),
          ) as Prisma.InputJsonValue,
          after: { deleted: true, rows, reason: input.reason.trim() },
        },
      })
      .catch((err: Error) =>
        this.logger.error(
          `Audit log failed tenant.delete ${tenantId}: ${err.message}`,
        ),
      );

    this.logger.warn(
      `Negocio borrado por ${actorUserId}: ${preview.name} (${tenantId}), ${rows} filas.`,
    );
    return { deleted: true, tenantId, rows };
  }

  private async countRows(tenantId: string): Promise<number> {
    const byTable = await this.rowsByTable(tenantId);
    return byTable
      .filter((t) => !KEEP_TABLES.has(t.table))
      .reduce((sum, t) => sum + t.n, 0);
  }

  /** Filas del negocio en cada tabla con "tenantId", en una sola consulta. */
  private async rowsByTable(
    tenantId: string,
  ): Promise<{ table: string; n: number }[]> {
    const tables = await this.prisma.$queryRaw<{ table_name: string }[]>`
      SELECT table_name FROM information_schema.columns
      WHERE table_schema = 'public' AND column_name = 'tenantId' AND table_name <> 'tenants'
      ORDER BY table_name`;
    if (!tables.length) return [];
    // Los nombres vienen del catálogo de Postgres, no del usuario.
    const sql = tables
      .map(
        (t) =>
          `SELECT '${t.table_name}' AS "table", count(*)::int AS n FROM "${t.table_name}" WHERE "tenantId" = $1`,
      )
      .join(' UNION ALL ');
    return this.prisma.$queryRawUnsafe<{ table: string; n: number }[]>(
      sql,
      tenantId,
    );
  }

  private async releaseWhatsApp(tenantId: string) {
    try {
      const manager = this.moduleRef.get(WhatsAppSessionManager, {
        strict: false,
      });
      await manager.releaseTenant(tenantId);
    } catch (err) {
      this.logger.warn(
        `No se pudo cerrar WhatsApp de ${tenantId}: ${(err as Error).message}`,
      );
    }
  }
}

/** Mismo slug que muestra la consola (toTenantDto) en el encabezado. */
export function confirmTextFor(name: string, id: string): string {
  const slug = name
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || id;
}
