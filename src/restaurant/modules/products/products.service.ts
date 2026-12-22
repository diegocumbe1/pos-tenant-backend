import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { PromotionsService } from '../promotions/promotions.service';
import type { PromotionPrice } from '../promotions/promotion-pricing';
import { TenantContext } from '../../../auth/types/tenant-context.interface';
import { CreateProductDto } from './dto/create-product.dto';
import { UpdateProductDto } from './dto/update-product.dto';
import {
  resolveFeatureValue,
  type FeatureOverrides,
} from '../../../platform/plans/plan-features';
import { PRODUCT_KIND } from './combo.util';

/** Componentes que se leen con cada producto (vacío si no es combo). */
const COMBO_ITEMS_INCLUDE = {
  comboItems: {
    orderBy: { sortOrder: 'asc' as const },
    include: {
      component: {
        select: {
          id: true,
          name: true,
          priceCOP: true,
          isAvailable: true,
          deletedAt: true,
        },
      },
    },
  },
};

type ProductWithComboItems = Prisma.ProductGetPayload<{
  include: typeof COMBO_ITEMS_INCLUDE;
}>;

@Injectable()
export class ProductsService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly promotions?: PromotionsService,
  ) {}

  async findAll(ctx: TenantContext) {
    const [rows, categories] = await Promise.all([
      this.prisma.product.findMany({
        where: {
          tenantId: ctx.tenantId,
          deletedAt: null,
          ...(ctx.branchId
            ? { OR: [{ branchId: null }, { branchId: ctx.branchId }] }
            : { branchId: null }),
        },
        include: COMBO_ITEMS_INCLUDE,
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      }),
      this.prisma.productCategory.findMany({
        where: {
          tenantId: ctx.tenantId,
          ...(ctx.branchId
            ? { OR: [{ branchId: null }, { branchId: ctx.branchId }] }
            : { branchId: null }),
        },
        orderBy: { sortOrder: 'asc' },
      }),
    ]);

    // Si el plan ya no incluye combos (bajó a Básico), salen de la carta y del
    // POS sin borrarse: al volver a subir de plan reaparecen igual. Solo se
    // consulta el plan cuando hay combos, para no sumar una query a todos.
    const hasCombos = rows.some((p) => p.kind === PRODUCT_KIND.COMBO);
    const combosAllowed = hasCombos ? await this.combosAllowed(ctx) : true;
    const visible = rows.filter(
      (p) => combosAllowed || p.kind !== PRODUCT_KIND.COMBO,
    );

    // Precio de hoy con promoción, calculado aquí para que el POS cobre lo mismo
    // que el backend guarda al agregar la línea. `priceCOP` sigue siendo el normal.
    const promoPrices = this.promotions
      ? this.promotions.priceProducts(
          await this.promotions.pricingContext(ctx.tenantId, ctx.branchId),
          visible,
        )
      : new Map<string, PromotionPrice>();

    const products = visible.map((p) => {
      const promo = promoPrices.get(p.id);
      return {
        ...this.toDto(p),
        promotion: promo
          ? {
              priceCOP: promo.priceCOP,
              ids: promo.applied.map((a) => a.id),
              name: promo.applied.map((a) => a.name).join(' + '),
            }
          : null,
      };
    });

    return { products, categories };
  }

  /** Un producto con la misma forma que `findAll` (para responder al crear/editar). */
  async findOneDto(ctx: TenantContext, id: string) {
    const product = await this.prisma.product.findFirst({
      where: { id, tenantId: ctx.tenantId, deletedAt: null },
      include: COMBO_ITEMS_INCLUDE,
    });
    if (!product) throw new NotFoundException(`Product ${id} not found`);
    return this.toDto(product);
  }

  /**
   * Forma pública de un producto. En un combo:
   *  - `comboItems`: sus componentes con cantidad y precio suelto actual.
   *  - `comboUnavailable`: componentes agotados o borrados. Mientras haya alguno,
   *    el combo sale como no disponible (`isAvailable: false`) aunque su propio
   *    interruptor esté encendido; `comboPaused` dice cómo está ese interruptor.
   */
  private toDto(product: ProductWithComboItems) {
    const { comboItems, ...rest } = product;
    if (product.kind !== PRODUCT_KIND.COMBO) return rest;
    const unavailable = comboItems
      .filter((item) => item.component.deletedAt || !item.component.isAvailable)
      .map((item) => item.component.name);
    return {
      ...rest,
      isAvailable: product.isAvailable && unavailable.length === 0,
      comboPaused: !product.isAvailable,
      comboUnavailable: unavailable,
      comboItems: comboItems.map((item) => ({
        productId: item.componentProductId,
        name: item.component.name,
        qty: item.qty,
        priceCOP: item.component.priceCOP,
      })),
    };
  }

  private async combosAllowed(ctx: TenantContext): Promise<boolean> {
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: ctx.tenantId },
      select: { plan: true, featureOverrides: true },
    });
    return (
      !!tenant &&
      !!resolveFeatureValue(
        tenant.plan,
        'combos',
        tenant.featureOverrides as FeatureOverrides | null,
      )
    );
  }

  async create(ctx: TenantContext, dto: CreateProductDto) {
    await this.assertCategoryAvailableForBranch(
      dto.categoryId,
      ctx.tenantId,
      ctx.branchId,
    );

    const product = await this.prisma.product.create({
      data: {
        ...dto,
        tenantId: ctx.tenantId,
        branchId: ctx.branchId || null,
        imageUrls: dto.imageUrls ?? [],
      },
    });

    // Precio inicial → primera entrada del histórico (best-effort: nunca bloquea el create).
    await this.recordPriceHistory(ctx, product.id, product.priceCOP, product.targetMarginPct);

    return product;
  }

  async update(ctx: TenantContext, id: string, dto: UpdateProductDto) {
    await this.assertBelongsToTenant(id, ctx.tenantId);
    if (dto.categoryId) {
      await this.assertCategoryAvailableForBranch(
        dto.categoryId,
        ctx.tenantId,
        ctx.branchId,
      );
    }

    // Si cambia precio o % objetivo, registra una entrada en el histórico (trazabilidad).
    const touchesPricing =
      dto.priceCOP !== undefined || dto.targetMarginPct !== undefined;

    const updated = await this.prisma.product.update({
      where: { id },
      data: dto,
    });

    if (touchesPricing) {
      await this.recordPriceHistory(ctx, id, updated.priceCOP, updated.targetMarginPct);
    }

    return this.findOneDto(ctx, id);
  }

  /**
   * Registra una entrada del histórico de precio. Best-effort: si la tabla aún no
   * existe (migración sin aplicar) o falla, NO bloquea el create/update del producto.
   */
  async recordPriceHistory(
    ctx: TenantContext,
    productId: string,
    priceCOP: number,
    targetMarginPct: number,
  ) {
    try {
      await this.prisma.productPriceHistory.create({
        data: {
          tenantId: ctx.tenantId,
          branchId: ctx.branchId || null,
          productId,
          priceCOP,
          targetMarginPct,
          changedByUserId: ctx.userId ?? null,
        },
      });
    } catch {
      // Trazabilidad no crítica: se ignora si la migración aún no está aplicada.
    }
  }

  async priceHistory(ctx: TenantContext, id: string) {
    await this.assertBelongsToTenant(id, ctx.tenantId);
    const history = await this.prisma.productPriceHistory.findMany({
      where: { tenantId: ctx.tenantId, productId: id },
      orderBy: { createdAt: 'desc' },
    });
    return { history };
  }

  async toggle(ctx: TenantContext, id: string) {
    await this.assertBelongsToTenant(id, ctx.tenantId);
    const product = await this.prisma.product.findUniqueOrThrow({
      where: { id },
      select: { isAvailable: true },
    });
    await this.prisma.product.update({
      where: { id },
      data: { isAvailable: !product.isAvailable },
    });
    // Misma forma que la lista: en un combo, `isAvailable` ya cuenta sus componentes.
    return this.findOneDto(ctx, id);
  }

  async remove(ctx: TenantContext, id: string) {
    await this.assertBelongsToTenant(id, ctx.tenantId);
    await this.prisma.product.update({
      where: { id },
      data: { deletedAt: new Date() },
    });
  }

  private async assertBelongsToTenant(id: string, tenantId: string) {
    const product = await this.prisma.product.findFirst({
      where: { id, deletedAt: null },
      select: { tenantId: true },
    });

    if (!product) {
      throw new NotFoundException(`Product ${id} not found`);
    }

    if (product.tenantId !== tenantId) {
      throw new ForbiddenException('Product does not belong to your tenant');
    }
  }

  /** Valida que la categoría sirva en esta sede y devuelve su id. */
  async categoryForBranch(ctx: TenantContext, categoryId: string) {
    await this.assertCategoryAvailableForBranch(
      categoryId,
      ctx.tenantId,
      ctx.branchId,
    );
    return categoryId;
  }

  private async assertCategoryAvailableForBranch(
    categoryId: string,
    tenantId: string,
    branchId: string,
  ) {
    const category = await this.prisma.productCategory.findFirst({
      where: { id: categoryId },
      select: { tenantId: true, branchId: true },
    });

    if (!category) {
      throw new BadRequestException(`Category ${categoryId} not found`);
    }

    if (category.tenantId !== tenantId) {
      throw new ForbiddenException('Category does not belong to your tenant');
    }

    if (category.branchId && category.branchId !== branchId) {
      throw new ForbiddenException('Category does not belong to this branch');
    }
  }
}
