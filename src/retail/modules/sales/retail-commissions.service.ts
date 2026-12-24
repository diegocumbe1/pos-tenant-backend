import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { TenantContext } from '../../../auth/types/tenant-context.interface';
import { formatCOP } from '../../../common/date.util';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  commissionBase,
  commissionCOP,
  discountPendingCommissions,
  logCommissionEvent,
  removeCommission,
} from '../../shared/retail-commissions';
import { RetailTenantHelper } from '../../shared/retail-tenant.helper';
import { ApplyCommissionsDto } from './dto/retail-commission.dto';
import { RetailSalesService } from './retail-sales.service';

type Tx = Prisma.TransactionClient;

/**
 * [VERTICAL_RETAIL] Ganancia de vendedores, aliados y bodegas.
 *
 * Una persona gana sobre SUS ventas (las que están a su nombre) y sobre las que
 * salieron de una bodega vinculada a ella aunque el comprador sea otro.
 */
@Injectable()
export class RetailCommissionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantHelper: RetailTenantHelper,
    private readonly sales: RetailSalesService,
  ) {}

  private readonly txOptions = { timeout: 30_000 };
  private readonly sync = (tx: Tx, saleId: string) =>
    this.sales.syncSalePayment(tx, saleId);

  async overview(ctx: TenantContext, customerId: string) {
    await this.assertCustomer(ctx, customerId);
    const customer = await this.prisma.retailCustomer.findUniqueOrThrow({
      where: { id: customerId },
      select: { commissionPct: true },
    });
    const { locations, rows } = await this.eligible(
      this.prisma,
      ctx,
      customerId,
    );
    const sales = rows.map(({ sale, own, baseCOP }) => {
      const commission = sale.commission;
      const mine = commission?.customerId === customerId ? commission : null;
      const discountedCOP =
        mine?.discounts.reduce((sum, row) => sum + row.amountCOP, 0) ?? 0;
      return {
        saleId: sale.id,
        code: sale.code,
        soldAt: sale.soldAt,
        /** false = salió de su bodega pero la compró otra persona. */
        own,
        customerName: sale.customer?.name ?? null,
        totalCOP: sale.totalCOP,
        balanceCOP: Math.max(0, sale.totalCOP - sale.paidCOP),
        baseCOP,
        /** La ganancia de esta venta ya es de otra persona. */
        takenBy: commission && !mine ? commission.beneficiaryName : null,
        commission: mine
          ? {
              baseCOP: mine.baseCOP,
              standardPct: mine.standardPct,
              standardCOP: mine.standardCOP,
              agreedCOP: mine.agreedCOP,
              discountedCOP,
              pendingCOP: mine.agreedCOP - discountedCOP,
              note: mine.note,
            }
          : null,
      };
    });
    const earnedCOP = sales.reduce(
      (sum, row) => sum + (row.commission?.agreedCOP ?? 0),
      0,
    );
    const discountedCOP = sales.reduce(
      (sum, row) => sum + (row.commission?.discountedCOP ?? 0),
      0,
    );
    return {
      commissionPct: customer.commissionPct,
      locations,
      sales,
      totals: {
        earnedCOP,
        discountedCOP,
        pendingCOP: earnedCOP - discountedCOP,
        debtCOP: sales.reduce(
          (sum, row) => sum + (row.own ? row.balanceCOP : 0),
          0,
        ),
      },
    };
  }

  /** Aplica (o reemplaza) la ganancia en las ventas elegidas. */
  async apply(
    ctx: TenantContext,
    customerId: string,
    dto: ApplyCommissionsDto,
  ) {
    await this.assertCustomer(ctx, customerId);
    const ids = dto.sales.map((row) => row.saleId);
    if (new Set(ids).size !== ids.length) {
      throw new BadRequestException('Hay una venta repetida');
    }
    await this.prisma.$transaction(async (tx) => {
      await this.lockCustomer(tx, customerId);
      const customer = await tx.retailCustomer.findUniqueOrThrow({
        where: { id: customerId },
        select: { name: true, commissionPct: true },
      });
      const { rows } = await this.eligible(tx, ctx, customerId);
      const byId = new Map(rows.map((row) => [row.sale.id, row]));

      for (const input of dto.sales) {
        const row = byId.get(input.saleId);
        if (!row) {
          throw new BadRequestException(
            `Una de las ventas no es de ${customer.name} ni salió de su bodega`,
          );
        }
        const { sale, baseCOP } = row;
        if (sale.commission && sale.commission.customerId !== customerId) {
          throw new BadRequestException(
            `La ganancia de ${sale.code} ya es de ${sale.commission.beneficiaryName}`,
          );
        }
        const pct = customer.commissionPct;
        if (pct === null && input.amountCOP === undefined) {
          throw new BadRequestException(
            `Define primero el porcentaje de ${customer.name}`,
          );
        }
        const standardCOP = commissionCOP(baseCOP, pct ?? 0);
        const agreedCOP = input.amountCOP ?? standardCOP;
        if (agreedCOP <= 0) {
          throw new BadRequestException(
            `${sale.code} no deja ganancia: su valor es ${formatCOP(baseCOP)}`,
          );
        }
        if (agreedCOP > baseCOP) {
          throw new BadRequestException(
            `La ganancia de ${sale.code} no puede superar lo vendido (${formatCOP(baseCOP)})`,
          );
        }
        await removeCommission(
          tx,
          ctx,
          sale.id,
          this.sync,
          'Se reemplazó por un valor nuevo',
        );
        await tx.retailSaleCommission.create({
          data: {
            tenantId: ctx.tenantId,
            branchId: ctx.branchId,
            saleId: sale.id,
            customerId,
            beneficiaryName: customer.name,
            baseCOP,
            standardPct: pct,
            standardCOP,
            agreedCOP,
            note: dto.note?.trim() || null,
            userId: ctx.userId,
            userName: ctx.name,
          },
        });
        await logCommissionEvent(
          tx,
          ctx,
          sale.id,
          `Ganancia de ${customer.name}: ${formatCOP(agreedCOP)}` +
            (pct === null
              ? ''
              : agreedCOP === standardCOP
                ? ` (${formatPct(pct)} de ${formatCOP(baseCOP)})`
                : ` (el ${formatPct(pct)} daba ${formatCOP(standardCOP)})`),
          dto.note?.trim() || null,
          { baseCOP, standardPct: pct, standardCOP, agreedCOP },
        );
      }
      if (dto.discountFromDebt !== false) {
        await discountPendingCommissions(tx, ctx, customerId, this.sync, ids);
      }
    }, this.txOptions);
    return this.overview(ctx, customerId);
  }

  /** Descuenta de su deuda todo lo que tenga pendiente. */
  async discountPending(ctx: TenantContext, customerId: string) {
    await this.assertCustomer(ctx, customerId);
    await this.prisma.$transaction(async (tx) => {
      await this.lockCustomer(tx, customerId);
      const done = await discountPendingCommissions(
        tx,
        ctx,
        customerId,
        this.sync,
      );
      if (done === 0) {
        throw new BadRequestException(
          'No hay nada por descontar: no tiene ganancia pendiente o no debe nada',
        );
      }
    }, this.txOptions);
    return this.overview(ctx, customerId);
  }

  async remove(ctx: TenantContext, saleId: string) {
    await this.tenantHelper.assertScopedRecord(
      'retailSale',
      ctx,
      saleId,
      'Sale',
    );
    await this.prisma.$transaction(async (tx) => {
      const removed = await removeCommission(
        tx,
        ctx,
        saleId,
        this.sync,
        'Quitada a mano',
      );
      if (!removed) {
        throw new BadRequestException('Esta venta no tiene ganancia aplicada');
      }
    }, this.txOptions);
    return { ok: true };
  }

  /**
   * La que nace al cerrar una revista. Si la venta quedó a nombre de la misma
   * persona, el descuento YA va en ella y aquí solo se deja la traza; si la
   * compró otra, se descuenta de lo que la persona deba.
   */
  async registerFromCount(
    ctx: TenantContext,
    input: {
      saleId: string;
      customerId: string;
      baseCOP: number;
      pct: number;
      amountCOP: number;
      alreadyDiscounted: boolean;
    },
  ) {
    await this.prisma.$transaction(async (tx) => {
      const customer = await tx.retailCustomer.findUniqueOrThrow({
        where: { id: input.customerId },
        select: { name: true },
      });
      await tx.retailSaleCommission.create({
        data: {
          tenantId: ctx.tenantId,
          branchId: ctx.branchId,
          saleId: input.saleId,
          customerId: input.customerId,
          beneficiaryName: customer.name,
          baseCOP: input.baseCOP,
          standardPct: input.pct,
          standardCOP: input.amountCOP,
          agreedCOP: input.amountCOP,
          note: 'Al cerrar la revista',
          userId: ctx.userId,
          userName: ctx.name,
          ...(input.alreadyDiscounted
            ? {
                discounts: {
                  create: {
                    tenantId: ctx.tenantId,
                    saleId: input.saleId,
                    amountCOP: input.amountCOP,
                  },
                },
              }
            : {}),
        },
      });
      await logCommissionEvent(
        tx,
        ctx,
        input.saleId,
        `Ganancia de ${customer.name}: ${formatCOP(input.amountCOP)} (${formatPct(input.pct)} de ${formatCOP(input.baseCOP)})` +
          (input.alreadyDiscounted ? ', ya descontada' : ''),
      );
      if (!input.alreadyDiscounted) {
        await discountPendingCommissions(tx, ctx, input.customerId, this.sync, [
          input.saleId,
        ]);
      }
    }, this.txOptions);
  }

  // ─── Interno ────────────────────────────────────────────────────────────────

  private async eligible(
    db: Tx | PrismaService,
    ctx: TenantContext,
    customerId: string,
  ) {
    const scope = { tenantId: ctx.tenantId, branchId: ctx.branchId };
    const locations = await db.retailStockLocation.findMany({
      where: { ...scope, customerId },
      select: { id: true, name: true },
    });
    const locationIds = locations.map((row) => row.id);
    const sales = await db.retailSale.findMany({
      where: {
        ...scope,
        status: 'COMPLETED',
        OR: [
          { customerId },
          { commission: { customerId } },
          ...(locationIds.length
            ? [{ items: { some: { locationId: { in: locationIds } } } }]
            : []),
        ],
      },
      orderBy: { soldAt: 'desc' },
      take: 500,
      include: {
        customer: { select: { name: true } },
        items: { select: { totalCOP: true, locationId: true } },
        commission: { include: { discounts: { select: { amountCOP: true } } } },
        commissionDiscounts: { select: { amountCOP: true } },
      },
    });
    return {
      locations,
      rows: sales.map((sale) => {
        const own = sale.customerId === customerId;
        return {
          sale,
          own,
          baseCOP: commissionBase(sale, own ? undefined : locationIds),
        };
      }),
    };
  }

  private assertCustomer(ctx: TenantContext, customerId: string) {
    return this.tenantHelper.assertScopedRecord(
      'retailCustomer',
      ctx,
      customerId,
      'Customer',
    );
  }

  /** Dos clics seguidos no pueden descontar dos veces la misma ganancia. */
  private lockCustomer(tx: Tx, customerId: string) {
    return tx.$queryRaw`SELECT "id" FROM "retail_customers" WHERE "id" = ${customerId} FOR UPDATE`;
  }
}

function formatPct(pct: number): string {
  return `${String(Math.round(pct * 100) / 100).replace('.', ',')}%`;
}
