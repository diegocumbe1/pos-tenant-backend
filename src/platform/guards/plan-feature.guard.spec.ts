import { ForbiddenException } from '@nestjs/common';
import { PlanFeatureGuard } from './plan-feature.guard';

function setup(
  feature: string | undefined,
  tenant: { plan: string; featureOverrides: unknown } | null,
) {
  const guard = new PlanFeatureGuard(
    { getAllAndOverride: () => feature } as never,
    { tenant: { findUnique: () => Promise.resolve(tenant) } } as never,
  );
  const ctx = {
    getHandler: () => null,
    getClass: () => null,
    switchToHttp: () => ({
      getRequest: () => ({ tenantContext: { tenantId: 't1' } }),
    }),
  };
  return guard.canActivate(ctx as never);
}

describe('PlanFeatureGuard', () => {
  it('deja pasar lo que no pide ninguna función', async () => {
    await expect(setup(undefined, null)).resolves.toBe(true);
  });

  it('KDS: Básico no, Pro sí', async () => {
    await expect(
      setup('kitchenDisplay', { plan: 'BASIC', featureOverrides: null }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      setup('kitchenDisplay', { plan: 'PRO', featureOverrides: null }),
    ).resolves.toBe(true);
  });

  it('el override del negocio manda sobre el plan', async () => {
    await expect(
      setup('kitchenDisplay', {
        plan: 'BASIC',
        featureOverrides: { kitchenDisplay: true },
      }),
    ).resolves.toBe(true);
    await expect(
      setup('cashClosing', {
        plan: 'PREMIUM',
        featureOverrides: { cashClosing: false },
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('el cierre de caja viene en Básico', async () => {
    await expect(
      setup('cashClosing', { plan: 'BASIC', featureOverrides: null }),
    ).resolves.toBe(true);
  });
});
