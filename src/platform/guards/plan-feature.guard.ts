import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { TenantContext } from '../../auth/types/tenant-context.interface';
import { PrismaService } from '../../prisma/prisma.service';
import {
  resolveFeatureValue,
  type FeatureOverrides,
  type PlanFeatureKey,
} from '../plans/plan-features';

const REQUIRE_PLAN_FEATURE_KEY = 'requirePlanFeature';

/** Exige que el plan del negocio (o su override) incluya la función. */
export const RequirePlanFeature = (feature: PlanFeatureKey) =>
  SetMetadata(REQUIRE_PLAN_FEATURE_KEY, feature);

/**
 * Barrera real de lo que se marca en el backoffice (Planes y precios). Va
 * después de TenantGuard, que es quien deja `tenantContext` en el request.
 */
@Injectable()
export class PlanFeatureGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const feature = this.reflector.getAllAndOverride<
      PlanFeatureKey | undefined
    >(REQUIRE_PLAN_FEATURE_KEY, [ctx.getHandler(), ctx.getClass()]);
    if (!feature) return true;

    const tenantContext = ctx
      .switchToHttp()
      .getRequest<{ tenantContext?: TenantContext }>().tenantContext;
    const tenant = tenantContext
      ? await this.prisma.tenant.findUnique({
          where: { id: tenantContext.tenantId },
          select: { plan: true, featureOverrides: true },
        })
      : null;
    const value =
      tenant &&
      resolveFeatureValue(
        tenant.plan,
        feature,
        tenant.featureOverrides as FeatureOverrides | null,
      );
    if (value) return true;
    throw new ForbiddenException({
      code: 'PLAN_FEATURE_NOT_INCLUDED',
      message: 'Tu plan actual no incluye esta función.',
      feature,
    });
  }
}
