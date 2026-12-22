import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { TenantContext } from '../../../auth/types/tenant-context.interface';
import {
  resolveFeatureValue,
  type FeatureOverrides,
} from '../../../platform/plans/plan-features';
import { calendarDayCO } from '../../../common/date.util';
import {
  conflictKey,
  priceWithPromotions,
  promotionCalendarsOverlap,
  sharedProductIds,
  stackPrice,
  type ConflictResolution,
  type PricedProduct,
  type PromotionConflictRule,
  type PromotionPrice,
  type PromotionRule,
} from './promotion-pricing';
import {
  PromotionConflictChoiceDto,
  TogglePromotionDto,
  UpsertPromotionDto,
} from './dto/promotion.dto';

const PROMOTION_INCLUDE = { targets: true } as const;
type PromotionWithTargets = Prisma.PromotionGetPayload<{
  include: typeof PROMOTION_INCLUDE;
}>;

/** Lo que hace falta para poner precio con promoción en una sede, un día. */
export interface PromotionPricingContext {
  /** El plan incluye promociones. Si no, nada aplica (las guardadas se conservan). */
  applies: boolean;
  weekdaysAllowed: boolean;
  day: string;
  rules: PromotionRule[];
  conflicts: PromotionConflictRule[];
}

/** Cuántos productos de muestra se mandan en el aviso de cruce. */
const CONFLICT_SAMPLE = 5;

/**
 * Promociones de restaurante (docs/PLAN_COMBOS_Y_PROMOCIONES_RESTAURANTE.md §3.2).
 *
 * El precio lo calcula `promotion-pricing.ts` (puro, copiado en el frontend).
 * Este servicio guarda las promociones, revisa el plan y obliga a que el dueño
 * decida qué pasa cuando dos coinciden antes de dejarlo guardar.
 */
@Injectable()
export class PromotionsService {
  constructor(private readonly prisma: PrismaService) {}

  // ─── Lectura ──────────────────────────────────────────────────────────────

  async list(ctx: TenantContext) {
    const [promotions, conflicts, plan] = await Promise.all([
      this.findPromotions(ctx.tenantId, ctx.branchId),
      this.prisma.promotionConflict.findMany({
        where: { tenantId: ctx.tenantId },
      }),
      this.planFlags(ctx.tenantId),
    ]);
    const ids = new Set(promotions.map((p) => p.id));
    return {
      applies: plan.applies,
      weekdaysAllowed: plan.weekdaysAllowed,
      maxActive: plan.maxActive,
      today: calendarDayCO(new Date()),
      promotions: promotions.map((p) => this.toDto(p)),
      conflicts: conflicts
        .filter((c) => ids.has(c.promotionAId) && ids.has(c.promotionBId))
        .map((c) => ({
          aId: c.promotionAId,
          bId: c.promotionBId,
          resolution: c.resolution as ConflictResolution,
        })),
    };
  }

  /**
   * Reglas vigentes para poner precio. Lo usan los pedidos y la carta pública.
   * `branchId` vacío = promociones de todo el negocio.
   */
  async pricingContext(
    tenantId: string,
    branchId: string | null | undefined,
  ): Promise<PromotionPricingContext> {
    const day = calendarDayCO(new Date());
    const plan = await this.planFlags(tenantId);
    if (!plan.applies) {
      return {
        applies: false,
        weekdaysAllowed: false,
        day,
        rules: [],
        conflicts: [],
      };
    }
    const promotions = await this.findPromotions(tenantId, branchId, {
      activeOn: day,
    });
    if (promotions.length === 0) {
      return { ...plan, day, rules: [], conflicts: [] };
    }
    const conflicts = await this.prisma.promotionConflict.findMany({
      where: { tenantId, promotionAId: { in: promotions.map((p) => p.id) } },
    });
    return {
      applies: true,
      weekdaysAllowed: plan.weekdaysAllowed,
      day,
      rules: promotions.map((p) => this.toRule(p)),
      conflicts: conflicts.map((c) => ({
        aId: c.promotionAId,
        bId: c.promotionBId,
        resolution: c.resolution as ConflictResolution,
      })),
    };
  }

  /** Precio con promoción de cada producto que tiene una; los demás no aparecen. */
  priceProducts(
    context: PromotionPricingContext,
    products: PricedProduct[],
  ): Map<string, PromotionPrice> {
    const prices = new Map<string, PromotionPrice>();
    if (!context.applies || context.rules.length === 0) return prices;
    for (const product of products) {
      const price = priceWithPromotions(
        product,
        context.rules,
        context.conflicts,
        {
          day: context.day,
          weekdaysAllowed: context.weekdaysAllowed,
        },
      );
      if (price) prices.set(product.id, price);
    }
    return prices;
  }

  // ─── Escritura ────────────────────────────────────────────────────────────

  async create(ctx: TenantContext, dto: UpsertPromotionDto) {
    const data = await this.validate(ctx, dto);
    const isActive = dto.isActive ?? true;
    if (isActive) await this.assertWithinLimit(ctx, data.endsOn);
    const draft = { ...data, id: '', isActive };
    const choices = await this.assertConflictsResolved(
      ctx,
      draft,
      dto.conflictResolutions,
    );

    const created = await this.prisma.$transaction(async (tx) => {
      const promotion = await tx.promotion.create({
        data: {
          tenantId: ctx.tenantId,
          branchId: ctx.branchId || null,
          name: data.name,
          isActive,
          discountType: data.discountType,
          discountValue: data.discountValue,
          startsOn: data.startsOn,
          endsOn: data.endsOn,
          weekdays: data.weekdays,
          createdByUserId: ctx.userId,
        },
      });
      await this.writeTargets(tx, ctx.tenantId, promotion.id, data);
      await this.writeConflicts(tx, ctx, promotion.id, choices);
      return promotion;
    });
    return this.findOneDto(ctx, created.id);
  }

  async update(ctx: TenantContext, id: string, dto: UpsertPromotionDto) {
    const current = await this.assertPromotion(ctx, id);
    const data = await this.validate(ctx, dto);
    const isActive = dto.isActive ?? current.isActive;
    if (isActive) await this.assertWithinLimit(ctx, data.endsOn, id);
    const choices = await this.assertConflictsResolved(
      ctx,
      { ...data, id, isActive },
      dto.conflictResolutions,
    );

    await this.prisma.$transaction(async (tx) => {
      await tx.promotion.update({
        where: { id },
        data: {
          name: data.name,
          isActive,
          discountType: data.discountType,
          discountValue: data.discountValue,
          startsOn: data.startsOn,
          endsOn: data.endsOn,
          weekdays: data.weekdays,
        },
      });
      await tx.promotionTarget.deleteMany({ where: { promotionId: id } });
      await this.writeTargets(tx, ctx.tenantId, id, data);
      await this.writeConflicts(tx, ctx, id, choices);
    });
    return this.findOneDto(ctx, id);
  }

  /** Pausar o reanudar. Reanudar revisa el límite y los cruces como al crear. */
  async toggle(ctx: TenantContext, id: string, dto: TogglePromotionDto) {
    const current = await this.assertPromotion(ctx, id);
    if (dto.isActive && !current.isActive) {
      const rule = this.toRule(current);
      await this.assertWithinLimit(ctx, rule.endsOn, id);
      if (rule.weekdays.length > 0)
        await this.assertWeekdaysAllowed(ctx.tenantId);
      const choices = await this.assertConflictsResolved(
        ctx,
        { ...rule, isActive: true },
        dto.conflictResolutions,
      );
      await this.prisma.$transaction(async (tx) => {
        await tx.promotion.update({ where: { id }, data: { isActive: true } });
        await this.writeConflicts(tx, ctx, id, choices);
      });
    } else if (!dto.isActive && current.isActive) {
      await this.prisma.promotion.update({
        where: { id },
        data: { isActive: false },
      });
    }
    return this.findOneDto(ctx, id);
  }

  async remove(ctx: TenantContext, id: string) {
    await this.assertPromotion(ctx, id);
    await this.prisma.$transaction([
      this.prisma.promotion.update({
        where: { id },
        data: { deletedAt: new Date(), isActive: false },
      }),
      // Sus decisiones de cruce ya no sirven: si vuelve, se decide de nuevo.
      this.prisma.promotionConflict.deleteMany({
        where: { OR: [{ promotionAId: id }, { promotionBId: id }] },
      }),
    ]);
    return { id, deleted: true };
  }

  // ─── Validación ───────────────────────────────────────────────────────────

  private async validate(ctx: TenantContext, dto: UpsertPromotionDto) {
    const name = dto.name.trim();
    const weekdays = [...new Set(dto.weekdays ?? [])].sort();
    const productIds = [...new Set(dto.productIds ?? [])];
    const categoryIds = [...new Set(dto.categoryIds ?? [])];
    const startsOn = dto.startsOn || null;
    const endsOn = dto.endsOn || null;

    if (
      dto.discountType === 'PERCENT' &&
      (dto.discountValue < 1 || dto.discountValue > 100)
    ) {
      throw new BadRequestException('El porcentaje va de 1 a 100.');
    }
    if (dto.discountType === 'AMOUNT_OFF' && dto.discountValue < 1) {
      throw new BadRequestException(
        'El valor a descontar debe ser mayor que 0.',
      );
    }
    if (startsOn && endsOn && endsOn < startsOn) {
      throw new BadRequestException(
        'La fecha final no puede ser antes de la inicial.',
      );
    }
    if (productIds.length === 0 && categoryIds.length === 0) {
      throw new BadRequestException(
        'Elige al menos un producto, combo o categoría.',
      );
    }
    if (weekdays.length > 0) await this.assertWeekdaysAllowed(ctx.tenantId);

    const branchScope = ctx.branchId
      ? { OR: [{ branchId: null }, { branchId: ctx.branchId }] }
      : { branchId: null };
    const [products, categories] = await Promise.all([
      productIds.length > 0
        ? this.prisma.product.findMany({
            where: {
              id: { in: productIds },
              tenantId: ctx.tenantId,
              deletedAt: null,
              ...branchScope,
            },
            select: { id: true },
          })
        : [],
      categoryIds.length > 0
        ? this.prisma.productCategory.findMany({
            where: {
              id: { in: categoryIds },
              tenantId: ctx.tenantId,
              ...branchScope,
            },
            select: { id: true },
          })
        : [],
    ]);
    if (
      products.length !== productIds.length ||
      categories.length !== categoryIds.length
    ) {
      throw new BadRequestException(
        'Uno de los productos o categorías ya no existe o no está en esta sede.',
      );
    }

    return {
      name,
      discountType: dto.discountType,
      discountValue: dto.discountValue,
      startsOn,
      endsOn,
      weekdays,
      productIds,
      categoryIds,
    };
  }

  /**
   * Límite de promociones activas del plan. Cuentan las activas que no han
   * vencido, también las programadas para más adelante: si no, en Pro se
   * podrían dejar listas veinte y "activarse" solas.
   */
  private async assertWithinLimit(
    ctx: TenantContext,
    endsOn: string | null,
    selfId?: string,
  ) {
    const today = calendarDayCO(new Date());
    // Una promoción ya vencida no ocupa cupo, ni siquiera la que se guarda.
    if (endsOn && endsOn < today) return;
    const plan = await this.planFlags(ctx.tenantId);
    if (!plan.applies) {
      throw new ForbiddenException({
        code: 'PLAN_FEATURE_NOT_INCLUDED',
        feature: 'promotions',
        message: 'Tu plan actual no incluye promociones.',
      });
    }
    if (!Number.isFinite(plan.maxActive)) return;
    const count = await this.prisma.promotion.count({
      where: {
        tenantId: ctx.tenantId,
        deletedAt: null,
        isActive: true,
        ...(selfId && { id: { not: selfId } }),
        OR: [{ endsOn: null }, { endsOn: { gte: today } }],
      },
    });
    if (count >= plan.maxActive) {
      throw new ForbiddenException({
        code: 'PLAN_LIMIT_REACHED',
        feature: 'maxActivePromotions',
        limit: plan.maxActive,
        message: `Tu plan permite ${plan.maxActive} promociones activas a la vez. Pausa una o mejora tu plan.`,
      });
    }
  }

  private async assertWeekdaysAllowed(tenantId: string) {
    const plan = await this.planFlags(tenantId);
    if (!plan.weekdaysAllowed) {
      throw new ForbiddenException({
        code: 'PLAN_FEATURE_NOT_INCLUDED',
        feature: 'promotionsWeekdays',
        message: 'Las promociones por día de la semana son del plan Premium.',
      });
    }
  }

  /**
   * Toda promoción activa que coincida con esta (mismo producto y fechas que se
   * tocan) necesita una decisión: la que viene en el DTO o la ya guardada. Si
   * falta alguna, 409 con cada cruce y el precio que daría cada opción.
   */
  private async assertConflictsResolved(
    ctx: TenantContext,
    promo: Omit<PromotionRule, 'productIds' | 'categoryIds'> & {
      productIds: string[];
      categoryIds: string[];
    },
    choicesDto: PromotionConflictChoiceDto[] | undefined,
  ): Promise<
    { otherId: string; resolution: ConflictResolution; thisIsA: boolean }[]
  > {
    if (!promo.isActive) return [];
    const others = (await this.findPromotions(ctx.tenantId, ctx.branchId))
      .filter((p) => p.id !== promo.id && p.isActive)
      .map((p) => this.toRule(p))
      .filter((other) => promotionCalendarsOverlap(promo, other));
    if (others.length === 0) return [];

    const products = await this.prisma.product.findMany({
      where: {
        tenantId: ctx.tenantId,
        deletedAt: null,
        ...(ctx.branchId
          ? { OR: [{ branchId: null }, { branchId: ctx.branchId }] }
          : { branchId: null }),
      },
      select: { id: true, name: true, categoryId: true, priceCOP: true },
      orderBy: { name: 'asc' },
    });

    const stored = promo.id
      ? await this.prisma.promotionConflict.findMany({
          where: {
            OR: [{ promotionAId: promo.id }, { promotionBId: promo.id }],
          },
        })
      : [];
    const choices = new Map(
      (choicesDto ?? []).map((c) => [c.otherPromotionId, c.choice]),
    );

    const resolved: {
      otherId: string;
      resolution: ConflictResolution;
      thisIsA: boolean;
    }[] = [];
    const missing: unknown[] = [];
    for (const other of others) {
      const shared = sharedProductIds(promo, other, products);
      if (shared.length === 0) continue;

      // Con id nuevo ('') la promoción que se guarda va de A: su id real aún no existe.
      const thisIsA = promo.id ? promo.id < other.id : true;
      const choice = choices.get(other.id);
      if (choice) {
        resolved.push({
          otherId: other.id,
          thisIsA,
          resolution:
            choice === 'BOTH'
              ? 'BOTH'
              : (choice === 'KEEP_THIS') === thisIsA
                ? 'KEEP_A'
                : 'KEEP_B',
        });
        continue;
      }
      const [aId, bId] = conflictKey(promo.id, other.id);
      if (
        promo.id &&
        stored.some((s) => s.promotionAId === aId && s.promotionBId === bId)
      ) {
        continue;
      }
      const sample = products
        .filter((p) => shared.includes(p.id))
        .slice(0, CONFLICT_SAMPLE);
      missing.push({
        otherPromotionId: other.id,
        otherName: other.name,
        sharedCount: shared.length,
        products: sample.map((p) => ({
          id: p.id,
          name: p.name,
          priceCOP: p.priceCOP,
          keepThisCOP: stackPrice(p.priceCOP, [promo]),
          keepOtherCOP: stackPrice(p.priceCOP, [other]),
          bothCOP: stackPrice(p.priceCOP, [promo, other]),
        })),
      });
    }
    if (missing.length > 0) {
      throw new ConflictException({
        code: 'PROMOTION_CONFLICTS_UNRESOLVED',
        message:
          'Esta promoción coincide con otra en algunos productos: elige qué se cobra.',
        conflicts: missing,
      });
    }
    return resolved;
  }

  // ─── Persistencia ─────────────────────────────────────────────────────────

  private async writeTargets(
    tx: Prisma.TransactionClient,
    tenantId: string,
    promotionId: string,
    data: { productIds: string[]; categoryIds: string[] },
  ) {
    await tx.promotionTarget.createMany({
      data: [
        ...data.productIds.map((productId) => ({
          tenantId,
          promotionId,
          productId,
        })),
        ...data.categoryIds.map((categoryId) => ({
          tenantId,
          promotionId,
          categoryId,
        })),
      ],
    });
  }

  private async writeConflicts(
    tx: Prisma.TransactionClient,
    ctx: TenantContext,
    promotionId: string,
    choices: {
      otherId: string;
      resolution: ConflictResolution;
      thisIsA: boolean;
    }[],
  ) {
    for (const choice of choices) {
      // Una promoción nueva se marcó como A; con el id real el par puede invertirse.
      const [aId, bId] = conflictKey(promotionId, choice.otherId);
      const thisIsA = aId === promotionId;
      let resolution = choice.resolution;
      if (resolution !== 'BOTH' && thisIsA !== choice.thisIsA) {
        resolution = resolution === 'KEEP_A' ? 'KEEP_B' : 'KEEP_A';
      }
      await tx.promotionConflict.upsert({
        where: {
          promotionAId_promotionBId: { promotionAId: aId, promotionBId: bId },
        },
        create: {
          tenantId: ctx.tenantId,
          promotionAId: aId,
          promotionBId: bId,
          resolution,
          decidedByUserId: ctx.userId,
        },
        update: {
          resolution,
          decidedByUserId: ctx.userId,
          decidedAt: new Date(),
        },
      });
    }
  }

  // ─── Helpers ──────────────────────────────────────────────────────────────

  private async planFlags(tenantId: string) {
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { plan: true, featureOverrides: true },
    });
    if (!tenant)
      return { applies: false, weekdaysAllowed: false, maxActive: 0 };
    const overrides = tenant.featureOverrides as FeatureOverrides | null;
    const rawMax = resolveFeatureValue(
      tenant.plan,
      'maxActivePromotions',
      overrides,
    );
    return {
      applies: !!resolveFeatureValue(tenant.plan, 'promotions', overrides),
      weekdaysAllowed: !!resolveFeatureValue(
        tenant.plan,
        'promotionsWeekdays',
        overrides,
      ),
      maxActive: typeof rawMax === 'number' ? rawMax : rawMax ? Infinity : 0,
    };
  }

  private findPromotions(
    tenantId: string,
    branchId: string | null | undefined,
    options: { activeOn?: string } = {},
  ) {
    const day = options.activeOn;
    return this.prisma.promotion.findMany({
      where: {
        tenantId,
        deletedAt: null,
        ...(branchId
          ? { OR: [{ branchId: null }, { branchId }] }
          : { branchId: null }),
        ...(day && {
          isActive: true,
          AND: [
            { OR: [{ startsOn: null }, { startsOn: { lte: day } }] },
            { OR: [{ endsOn: null }, { endsOn: { gte: day } }] },
          ],
        }),
      },
      include: PROMOTION_INCLUDE,
      orderBy: { createdAt: 'desc' },
    });
  }

  private async findOneDto(ctx: TenantContext, id: string) {
    const promotion = await this.prisma.promotion.findFirst({
      where: { id, tenantId: ctx.tenantId },
      include: PROMOTION_INCLUDE,
    });
    if (!promotion) throw new NotFoundException('Promoción no encontrada');
    return this.toDto(promotion);
  }

  private async assertPromotion(ctx: TenantContext, id: string) {
    const promotion = await this.prisma.promotion.findFirst({
      where: { id, tenantId: ctx.tenantId, deletedAt: null },
      include: PROMOTION_INCLUDE,
    });
    if (!promotion) throw new NotFoundException('Promoción no encontrada');
    return promotion;
  }

  private toRule(p: PromotionWithTargets): PromotionRule {
    return {
      id: p.id,
      name: p.name,
      isActive: p.isActive,
      discountType: p.discountType as PromotionRule['discountType'],
      discountValue: p.discountValue,
      startsOn: p.startsOn,
      endsOn: p.endsOn,
      weekdays: p.weekdays,
      productIds: p.targets.flatMap((t) => (t.productId ? [t.productId] : [])),
      categoryIds: p.targets.flatMap((t) =>
        t.categoryId ? [t.categoryId] : [],
      ),
    };
  }

  private toDto(p: PromotionWithTargets) {
    return {
      ...this.toRule(p),
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
    };
  }
}
