import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { TenantContext } from '../../../auth/types/tenant-context.interface';
import {
  resolveFeatureValue,
  type FeatureOverrides,
  type PlanFeatureKey,
} from '../../../platform/plans/plan-features';
import { UpsertComboDto } from './dto/combo.dto';
import { PRODUCT_KIND } from './combo.util';
import { ProductsService } from './products.service';

const COMBO_CATEGORY_NAME = 'Combos';
const COMBO_CATEGORY_EMOJI = '🍱';

/**
 * Combos de restaurante (docs/PLAN_COMBOS_Y_PROMOCIONES_RESTAURANTE.md §3.1).
 *
 * Un combo es un producto con `kind = COMBO` y sus componentes en
 * `product_combo_items`. Así el POS, la carta, la comanda y los reportes lo
 * tratan como cualquier producto; solo el inventario y el costo lo "abren" en
 * sus componentes (ver OrdersService.consumeStockForItems).
 *
 * El plan se revisa aquí además del guard de la ruta: el límite `maxCombos` es
 * un número que solo se puede contar contra la base.
 */
@Injectable()
export class CombosService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly products: ProductsService,
  ) {}

  async create(ctx: TenantContext, dto: UpsertComboDto) {
    await this.assertWithinLimit(ctx);
    const items = await this.validateComponents(ctx, dto.items);
    const categoryId = dto.categoryId
      ? await this.products.categoryForBranch(ctx, dto.categoryId)
      : await this.ensureComboCategory(ctx);

    const combo = await this.prisma.$transaction(async (tx) => {
      const product = await tx.product.create({
        data: {
          tenantId: ctx.tenantId,
          branchId: ctx.branchId || null,
          categoryId,
          kind: PRODUCT_KIND.COMBO,
          name: dto.name.trim(),
          description: dto.description?.trim() || null,
          emoji: dto.emoji ?? null,
          imageUrls: dto.imageUrls ?? [],
          priceCOP: dto.priceCOP,
          isAvailable: dto.isAvailable ?? true,
        },
      });
      await tx.productComboItem.createMany({
        data: items.map((item, index) => ({
          tenantId: ctx.tenantId,
          comboProductId: product.id,
          componentProductId: item.productId,
          qty: item.qty,
          sortOrder: index,
        })),
      });
      return product;
    });

    await this.products.recordPriceHistory(
      ctx,
      combo.id,
      combo.priceCOP,
      combo.targetMarginPct,
    );
    return this.products.findOneDto(ctx, combo.id);
  }

  async update(ctx: TenantContext, id: string, dto: UpsertComboDto) {
    const current = await this.assertCombo(ctx, id);
    const items = await this.validateComponents(ctx, dto.items, id);
    const categoryId = dto.categoryId
      ? await this.products.categoryForBranch(ctx, dto.categoryId)
      : current.categoryId;

    await this.prisma.$transaction(async (tx) => {
      await tx.product.update({
        where: { id },
        data: {
          categoryId,
          name: dto.name.trim(),
          description: dto.description?.trim() || null,
          emoji: dto.emoji ?? null,
          ...(dto.imageUrls !== undefined && { imageUrls: dto.imageUrls }),
          priceCOP: dto.priceCOP,
          ...(dto.isAvailable !== undefined && {
            isAvailable: dto.isAvailable,
          }),
        },
      });
      // Reemplazo completo: las ventas ya hechas guardan su propia foto de
      // componentes, así que cambiar el combo no las toca.
      await tx.productComboItem.deleteMany({ where: { comboProductId: id } });
      await tx.productComboItem.createMany({
        data: items.map((item, index) => ({
          tenantId: ctx.tenantId,
          comboProductId: id,
          componentProductId: item.productId,
          qty: item.qty,
          sortOrder: index,
        })),
      });
    });

    if (current.priceCOP !== dto.priceCOP) {
      await this.products.recordPriceHistory(
        ctx,
        id,
        dto.priceCOP,
        current.targetMarginPct,
      );
    }
    return this.products.findOneDto(ctx, id);
  }

  /** Valor efectivo de una función del plan para el negocio (plan + override). */
  private async feature(ctx: TenantContext, key: PlanFeatureKey) {
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: ctx.tenantId },
      select: { plan: true, featureOverrides: true },
    });
    if (!tenant) return false;
    return resolveFeatureValue(
      tenant.plan,
      key,
      tenant.featureOverrides as FeatureOverrides | null,
    );
  }

  private async assertWithinLimit(ctx: TenantContext) {
    const raw = await this.feature(ctx, 'maxCombos');
    const max = typeof raw === 'number' ? raw : raw ? Infinity : 0;
    if (!Number.isFinite(max)) return;
    const count = await this.prisma.product.count({
      where: {
        tenantId: ctx.tenantId,
        kind: PRODUCT_KIND.COMBO,
        deletedAt: null,
      },
    });
    if (count >= max) {
      throw new ForbiddenException({
        code: 'PLAN_LIMIT_REACHED',
        feature: 'maxCombos',
        limit: max,
        message: `Tu plan permite hasta ${max} combos. Borra uno o mejora tu plan para crear más.`,
      });
    }
  }

  /**
   * Componentes válidos: productos normales del negocio, visibles en esta sede,
   * sin repetir y sin otro combo adentro. Devuelve la lista en el orden recibido.
   */
  private async validateComponents(
    ctx: TenantContext,
    items: UpsertComboDto['items'],
    selfId?: string,
  ) {
    const ids = items.map((item) => item.productId);
    if (new Set(ids).size !== ids.length) {
      throw new BadRequestException(
        'Un producto aparece dos veces en el combo: súmale la cantidad en una sola línea.',
      );
    }
    if (selfId && ids.includes(selfId)) {
      throw new BadRequestException('Un combo no puede contenerse a sí mismo.');
    }
    const totalUnits = items.reduce((sum, item) => sum + item.qty, 0);
    if (totalUnits < 2) {
      throw new BadRequestException(
        'Un combo necesita al menos 2 unidades (por ejemplo, 2 productos distintos o 2 del mismo).',
      );
    }

    const found = await this.prisma.product.findMany({
      where: {
        id: { in: ids },
        tenantId: ctx.tenantId,
        deletedAt: null,
        ...(ctx.branchId
          ? { OR: [{ branchId: null }, { branchId: ctx.branchId }] }
          : { branchId: null }),
      },
      select: { id: true, name: true, kind: true },
    });
    const byId = new Map(found.map((p) => [p.id, p]));
    for (const id of ids) {
      const product = byId.get(id);
      if (!product) {
        throw new BadRequestException(
          'Uno de los productos del combo ya no existe o no está en esta sede.',
        );
      }
      if (product.kind === PRODUCT_KIND.COMBO) {
        throw new BadRequestException(
          `"${product.name}" es un combo: un combo no puede llevar otro combo.`,
        );
      }
    }
    return items;
  }

  /** Categoría "Combos" de la sede; se crea la primera vez. */
  private async ensureComboCategory(ctx: TenantContext): Promise<string> {
    const branchId = ctx.branchId || null;
    const existing = await this.prisma.productCategory.findFirst({
      where: { tenantId: ctx.tenantId, branchId, name: COMBO_CATEGORY_NAME },
      select: { id: true },
    });
    if (existing) return existing.id;

    const first = await this.prisma.productCategory.findFirst({
      where: { tenantId: ctx.tenantId, branchId },
      orderBy: { sortOrder: 'asc' },
      select: { sortOrder: true },
    });
    const created = await this.prisma.productCategory.create({
      data: {
        tenantId: ctx.tenantId,
        branchId,
        name: COMBO_CATEGORY_NAME,
        emoji: COMBO_CATEGORY_EMOJI,
        // De primera en la carta: un combo es lo primero que se quiere ofrecer.
        sortOrder: (first?.sortOrder ?? 0) - 1,
      },
      select: { id: true },
    });
    return created.id;
  }

  private async assertCombo(ctx: TenantContext, id: string) {
    const product = await this.prisma.product.findFirst({
      where: { id, tenantId: ctx.tenantId, deletedAt: null },
    });
    if (!product || product.kind !== PRODUCT_KIND.COMBO) {
      throw new NotFoundException('Combo no encontrado');
    }
    return product;
  }
}
