import { PrismaService } from '../../prisma/prisma.service';
import {
  FeatureOverrides,
  resolveFeatureValue,
} from '../../platform/plans/plan-features';

export interface CapturePolicy {
  /** Este negocio puede registrar por WhatsApp. */
  enabled: boolean;
  /** Hasta cuánto se confirma con código. `null` = sin tope. */
  maxCOP: number | null;
}

/** Lo que el backoffice le dio al negocio: valor del plan, o su propio ajuste. */
export async function capturePolicyOf(
  prisma: PrismaService,
  tenantId: string,
): Promise<CapturePolicy> {
  const tenant = await prisma.tenant.findUnique({
    where: { id: tenantId },
    select: { plan: true, featureOverrides: true },
  });
  if (!tenant) return { enabled: false, maxCOP: 0 };
  const overrides = tenant.featureOverrides as FeatureOverrides | null;
  const max = resolveFeatureValue(
    tenant.plan,
    'whatsappCaptureMaxCOP',
    overrides,
  );
  return {
    enabled:
      resolveFeatureValue(tenant.plan, 'whatsappCapture', overrides) === true,
    maxCOP:
      typeof max !== 'number'
        ? 0
        : Number.isFinite(max)
          ? Math.max(0, max)
          : null,
  };
}
