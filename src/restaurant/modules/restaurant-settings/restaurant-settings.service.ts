import { ForbiddenException, Injectable } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { TenantContext } from '../../../auth/types/tenant-context.interface';
import {
  resolveFeatureValue,
  type FeatureOverrides,
} from '../../../platform/plans/plan-features';

export const DISCOUNT_PERMISSION = 'restaurant:orders:discount';

/** Puede aplicar descuentos al cobrar: el dueño siempre; los demás con el permiso. */
export function canApplyDiscount(ctx: TenantContext): boolean {
  return (
    ctx.isRoot ||
    ctx.roleCode === 'OWNER' ||
    ctx.permissions.has(DISCOUNT_PERMISSION)
  );
}

/**
 * Ajustes de caja del restaurante (F2B, docs/PLAN_COMBOS_Y_PROMOCIONES_RESTAURANTE.md §2.5).
 * Hoy solo el interruptor del descuento manual: viene apagado y lo enciende el
 * dueño. Funciona solo si además el plan incluye `manualDiscount` (Premium).
 */
@Injectable()
export class RestaurantSettingsService {
  constructor(private readonly prisma: PrismaService) {}

  async get(ctx: TenantContext) {
    const [settings, planAllows] = await Promise.all([
      this.prisma.restaurantSettings.findUnique({
        where: { tenantId: ctx.tenantId },
      }),
      this.planAllowsDiscount(ctx.tenantId),
    ]);
    const enabled = settings?.manualDiscountEnabled ?? false;
    return {
      manualDiscount: {
        /** El plan lo incluye (Premium o override). */
        planAllows,
        /** El dueño lo activó en Ajustes. */
        enabled,
        /** Esta persona lo puede usar ahora mismo. */
        canApply: planAllows && enabled && canApplyDiscount(ctx),
      },
    };
  }

  async update(ctx: TenantContext, dto: { manualDiscountEnabled: boolean }) {
    if (!ctx.isRoot && ctx.roleCode !== 'OWNER') {
      throw new ForbiddenException(
        'Solo el dueño puede cambiar los ajustes de caja.',
      );
    }
    if (
      dto.manualDiscountEnabled &&
      !(await this.planAllowsDiscount(ctx.tenantId))
    ) {
      throw new ForbiddenException({
        code: 'PLAN_FEATURE_NOT_INCLUDED',
        feature: 'manualDiscount',
        message: 'El descuento en caja es del plan Premium.',
      });
    }
    await this.prisma.restaurantSettings.upsert({
      where: { tenantId: ctx.tenantId },
      create: {
        tenantId: ctx.tenantId,
        manualDiscountEnabled: dto.manualDiscountEnabled,
        updatedByUserId: ctx.userId,
      },
      update: {
        manualDiscountEnabled: dto.manualDiscountEnabled,
        updatedByUserId: ctx.userId,
      },
    });
    return this.get(ctx);
  }

  /** Plan + interruptor encendidos. Lo usa el cobro para validar. */
  async discountAvailable(tenantId: string): Promise<boolean> {
    const [settings, planAllows] = await Promise.all([
      this.prisma.restaurantSettings.findUnique({ where: { tenantId } }),
      this.planAllowsDiscount(tenantId),
    ]);
    return planAllows && !!settings?.manualDiscountEnabled;
  }

  private async planAllowsDiscount(tenantId: string): Promise<boolean> {
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { plan: true, featureOverrides: true },
    });
    return (
      !!tenant &&
      !!resolveFeatureValue(
        tenant.plan,
        'manualDiscount',
        tenant.featureOverrides as FeatureOverrides | null,
      )
    );
  }
}
