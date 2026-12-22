import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  UnprocessableEntityException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { CashMovementType, OrderEventType, Prisma } from '@prisma/client';
import { performance } from 'perf_hooks';
import { PrismaService } from '../../../prisma/prisma.service';
import { TenantContext } from '../../../auth/types/tenant-context.interface';
import { CreateOrderDto, OrderItemDto } from './dto/create-order.dto';
import { AddItemsDto } from './dto/add-items.dto';
import { CloseOrderDto } from './dto/close-order.dto';
import { RegisterPaymentDto } from './dto/payment.dto';
import { VoidOrderDto } from './dto/void-order.dto';
import { CancelKitchenTicketDto } from './dto/cancel-kitchen-ticket.dto';
import { CancelOrderItemDto } from './dto/cancel-order-item.dto';
import { PromotionsService } from '../promotions/promotions.service';
import {
  RestaurantSettingsService,
  canApplyDiscount,
} from '../restaurant-settings/restaurant-settings.service';
import { PRICE_ROUNDING } from '../promotions/promotion-pricing';
import type { PromotionPrice } from '../promotions/promotion-pricing';
import { SERVICE_METHOD } from './service-payment';
import {
  KITCHEN_TICKET_UPDATED,
  KitchenTicketUpdatedEvent,
  ORDER_CLOSED,
  OrderClosedEvent,
  TABLE_UPDATED,
  TableUpdatedEvent,
} from '../../../realtime/realtime.events';
import { OrderEventsService } from '../order-events/order-events.service';
import { PrintJobsService } from '../printing/print-jobs.service';
import { PrintingDocumentService } from '../printing/printing-document.service';
import { ReceiptsService } from '../receipts/receipts.service';
import { NotificationDispatcherService } from '../../../notifications/notification-dispatcher.service';
import { RequestMetricsStore } from '../../../monitoring/request-metrics.store';
import { convertQuantity as convertUnitQuantity } from '../inventory/unit-conversion';
import { productUnitCostCOP } from '../inventory/recipe-cost';
import { valueIngredientAt } from '../inventory/stock-valuation';
import {
  PRODUCT_KIND,
  comboComponentLabels,
  parseComboComponents,
  type ComboComponentSnapshot,
} from '../products/combo.util';
import {
  resolveFeatureValue,
  type FeatureOverrides,
} from '../../../platform/plans/plan-features';

// Opciones para las transacciones interactivas de órdenes. El default de
// Prisma es timeout 5s / maxWait 2s, que se queda corto cuando la DB está
// lejos (cada query es un round-trip de ~200ms) y la tx hace varias queries
// → P2028 "Transaction not found". Damos holgura sin colgar indefinidamente.
const ORDER_TX_OPTIONS = { maxWait: 10_000, timeout: 20_000 } as const;

const ORDER_INCLUDE = {
  items: {
    include: { product: { select: { id: true, name: true, priceCOP: true } } },
  },
  kitchenTickets: { include: { items: true } },
  paymentSplits: { include: { contributions: true, items: true } },
} as const;

/** Componentes de un combo, leídos junto con el producto al venderlo. */
const COMBO_COMPONENTS_INCLUDE = {
  comboItems: {
    orderBy: { sortOrder: 'asc' as const },
    include: { component: { select: { name: true, deletedAt: true } } },
  },
};
type ProductWithComboComponents = Prisma.ProductGetPayload<{
  include: typeof COMBO_COMPONENTS_INCLUDE;
}>;

/** Descuento que ya traía la cuenta al aplicar uno en caja (promoción o combo). */
type PriorDiscount = {
  kind: 'promotion' | 'combo';
  name: string;
  promotionName: string | null;
  qty: number;
  /** Ahorro de la promoción; null en un combo (su ahorro ya va en su precio). */
  savingCOP: number | null;
};

const DISCOUNT_REASON_LABELS: Record<string, string> = {
  frequent: 'Cliente frecuente',
  compensation: 'Compensación por demora o error',
  employee: 'Empleado',
  negotiation: 'Negociación',
  other: 'Otro',
};

@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventEmitter2,
    private readonly orderEvents: OrderEventsService,
    private readonly printJobs: PrintJobsService,
    private readonly printingDocs: PrintingDocumentService,
    private readonly receipts: ReceiptsService,
    private readonly notifications: NotificationDispatcherService,
    // Opcional para que los tests que arman el servicio a mano no lo necesiten.
    @Optional() private readonly promotions?: PromotionsService,
    @Optional() private readonly restaurantSettings?: RestaurantSettingsService,
  ) {}

  async findAll(ctx: TenantContext, status = 'OPEN', tableId?: string) {
    const orders = await this.prisma.order.findMany({
      where: {
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        status,
        ...(tableId ? { tableId } : {}),
      },
      include: ORDER_INCLUDE,
      orderBy: { createdAt: 'desc' },
    });

    return { orders: orders.map(this.mapOrder) };
  }

  async findOne(ctx: TenantContext, id: string) {
    const order = await this.prisma.order.findFirst({
      where: { id, tenantId: ctx.tenantId },
      include: ORDER_INCLUDE,
    });
    if (!order) throw new NotFoundException(`Order ${id} not found`);
    return this.mapOrder(order);
  }

  async create(ctx: TenantContext, dto: CreateOrderDto) {
    const items = dto.items ?? [];
    const table = await this.prisma.restaurantTable.findFirst({
      where: {
        id: dto.tableId,
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
      },
    });
    if (!table) throw new NotFoundException(`Table ${dto.tableId} not found`);

    // Idempotencia por mesa: si ya hay una orden OPEN, REUSARLA en vez de crear
    // una segunda. Evita órdenes duplicadas por carreras del cliente o estados
    // inconsistentes (la mesa veía una orden y el otro cliente otra → "duplicado").
    const existingOpen = await this.prisma.order.findFirst({
      where: {
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        tableId: dto.tableId,
        status: 'OPEN',
      },
      select: { id: true },
    });
    if (existingOpen) {
      if (items.length > 0) {
        return this.addItems(ctx, existingOpen.id, { items });
      }
      return this.findOne(ctx, existingOpen.id);
    }

    // No hay orden abierta: solo bloquea si la mesa está fuera de juego.
    if (table.status === 'RESERVED' || table.status === 'CLOSED')
      throw new ConflictException(
        `Table is not available (status: ${table.status})`,
      );

    // Sin repetir: el mismo producto puede venir en varias líneas (normal y con
    // opciones) y la consulta lo devuelve una sola vez.
    const productIds = [...new Set(items.map((i) => i.productId))];
    const products = await this.prisma.product.findMany({
      where: {
        id: { in: productIds },
        tenantId: ctx.tenantId,
        deletedAt: null,
      },
      include: COMBO_COMPONENTS_INCLUDE,
    });
    if (products.length !== productIds.length)
      throw new NotFoundException('One or more products not found');
    await this.assertCombosSellable(ctx, products);

    const productMap = new Map(products.map((p) => [p.id, p]));
    const promoPrices = await this.promotionPrices(ctx, products);

    const order = await this.prisma.$transaction(async (tx) => {
      const newOrder = await tx.order.create({
        data: {
          tenantId: ctx.tenantId,
          branchId: ctx.branchId,
          tableId: dto.tableId,
          terminalId: dto.terminalId,
          waiterId: dto.waiterId,
          status: 'OPEN',
          items:
            items.length > 0
              ? {
                  create: items.map((i) => ({
                    productId: i.productId,
                    name: productMap.get(i.productId)!.name,
                    qty: i.qty,
                    sentQty: 0,
                    ...this.itemOptionData(
                      i,
                      productMap.get(i.productId)!.priceCOP,
                      promoPrices.get(i.productId),
                    ),
                    comboComponents: this.comboSnapshot(
                      productMap.get(i.productId)!,
                    ),
                  })),
                }
              : undefined,
        },
        include: ORDER_INCLUDE,
      });

      await tx.restaurantTable.update({
        where: { id: dto.tableId },
        data: { status: 'PREPARING' },
      });

      // Un solo `createMany` (OPENED + un ITEM_ADDED por ítem) en lugar de
      // N inserts en serie: evita multiplicar la latencia dentro de la tx.
      await this.orderEvents.recordMany(
        [
          {
            tenantId: ctx.tenantId,
            orderId: newOrder.id,
            actor: ctx,
            type: OrderEventType.OPENED,
            metadata: {
              tableId: dto.tableId,
              terminalId: dto.terminalId ?? null,
              waiterId: dto.waiterId ?? null,
            },
          },
          ...items.map((item) => {
            const product = productMap.get(item.productId)!;
            return {
              tenantId: ctx.tenantId,
              orderId: newOrder.id,
              actor: ctx,
              type: OrderEventType.ITEM_ADDED,
              metadata: {
                productId: item.productId,
                name: product.name,
                priceCOP: product.priceCOP,
                previousQty: 0,
                newQty: item.qty,
                deltaQty: item.qty,
              },
            };
          }),
        ],
        tx,
      );

      return newOrder;
    }, ORDER_TX_OPTIONS);

    this.events.emit(TABLE_UPDATED, {
      tenantId: ctx.tenantId,
      branchId: ctx.branchId,
      tableId: dto.tableId,
      reason: 'order-opened',
    } satisfies TableUpdatedEvent);

    return this.mapOrder(order);
  }

  async addItems(ctx: TenantContext, id: string, dto: AddItemsDto) {
    const order = await this.assertOpenOrder(id, ctx.tenantId);

    // Identidad por LÍNEA (lineKey), no por producto: el mismo producto puede
    // venir en varias líneas con distintas notas/opciones y cada una es una
    // fila independiente.
    const existingByKey = new Map(order.items.map((i) => [i.lineKey, i]));

    // Solo las líneas nuevas necesitan el catálogo (nombre y precio). Se cuentan
    // productos distintos, no líneas: comparar contra las líneas rechazaba la mesa
    // entera cuando un producto iba dos veces. Y un producto borrado del catálogo
    // que ya estaba en la mesa no debe impedir agregar otros.
    const productIds = [
      ...new Set(
        dto.items
          .filter((item) => !existingByKey.has(this.lineKeyOf(item)))
          .map((item) => item.productId),
      ),
    ];
    const products =
      productIds.length > 0
        ? await this.prisma.product.findMany({
            where: {
              id: { in: productIds },
              tenantId: ctx.tenantId,
              deletedAt: null,
            },
            include: COMBO_COMPONENTS_INCLUDE,
          })
        : [];
    if (products.length !== productIds.length)
      throw new NotFoundException('One or more products not found');
    await this.assertCombosSellable(ctx, products);

    const productMap = new Map(products.map((p) => [p.id, p]));
    const promoPrices = await this.promotionPrices(ctx, products);

    // Semántica aditiva/merge: el payload agrega líneas nuevas y actualiza la
    // cantidad de las que ya existen. Las líneas de la orden que NO vengan en
    // el payload se dejan intactas (no se eliminan). Las eliminaciones, si se
    // necesitan, van por replacePending o por un endpoint aparte.
    const changedItems = dto.items
      .map((item) => ({
        desired: item,
        existing: existingByKey.get(this.lineKeyOf(item)),
      }))
      .filter(
        (entry) => entry.existing && entry.existing.qty !== entry.desired.qty,
      );
    const addedItems = dto.items.filter(
      (item) => !existingByKey.has(this.lineKeyOf(item)),
    );

    // Reconciliación de pendientes: cuando el frontend manda el set COMPLETO de
    // líneas pendientes (replacePending), las líneas no enviadas a cocina
    // (sentQty === 0) que ya NO estén en el payload se eliminan. Así, restar la
    // última unidad de una línea persiste (antes se "revivía" al rehidratar).
    // Las líneas ya enviadas a cocina (sentQty > 0) nunca se eliminan por aquí.
    const payloadKeys = new Set(dto.items.map((i) => this.lineKeyOf(i)));
    const removedItems = dto.replacePending
      ? order.items.filter(
          (existing) =>
            existing.sentQty === 0 && !payloadKeys.has(existing.lineKey),
        )
      : [];

    for (const item of dto.items) {
      const existing = existingByKey.get(this.lineKeyOf(item));
      if (existing && item.qty < existing.sentQty) {
        throw new UnprocessableEntityException(
          `Cannot reduce ${existing.name} below sent quantity (${existing.sentQty})`,
        );
      }
    }

    await this.prisma.$transaction(async (tx) => {
      // Ítems nuevos en un solo insert.
      if (addedItems.length > 0) {
        await tx.orderItem.createMany({
          data: addedItems.map((item) => ({
            orderId: id,
            productId: item.productId,
            name: productMap.get(item.productId)!.name,
            qty: item.qty,
            sentQty: 0,
            ...this.itemOptionData(
              item,
              productMap.get(item.productId)!.priceCOP,
              promoPrices.get(item.productId),
            ),
            comboComponents: this.comboSnapshot(
              productMap.get(item.productId)!,
            ),
          })),
        });
      }

      // Solo actualizamos los ítems cuya cantidad realmente cambió.
      for (const entry of changedItems) {
        await tx.orderItem.update({
          where: { id: entry.existing!.id },
          data: { qty: entry.desired.qty },
        });
      }

      // Eliminación de pendientes quitados por el mesero (replacePending).
      if (removedItems.length > 0) {
        await tx.orderItem.deleteMany({
          where: { id: { in: removedItems.map((item) => item.id) } },
        });
      }

      await this.orderEvents.ensureOpened(
        ctx.tenantId,
        id,
        order.createdAt,
        tx,
        ctx,
      );

      // Eventos (added/updated) en un solo createMany.
      await this.orderEvents.recordMany(
        [
          ...addedItems.map((item) => {
            const product = productMap.get(item.productId)!;
            return {
              tenantId: ctx.tenantId,
              orderId: id,
              actor: ctx,
              type: OrderEventType.ITEM_ADDED,
              metadata: {
                productId: item.productId,
                name: product.name,
                priceCOP: product.priceCOP,
                previousQty: 0,
                newQty: item.qty,
                deltaQty: item.qty,
              },
            };
          }),
          ...changedItems.map((entry) => {
            const existing = entry.existing!;
            return {
              tenantId: ctx.tenantId,
              orderId: id,
              actor: ctx,
              type: OrderEventType.ITEM_UPDATED,
              metadata: {
                productId: existing.productId,
                name: existing.name,
                priceCOP: existing.priceCOP,
                previousQty: existing.qty,
                newQty: entry.desired.qty,
                deltaQty: entry.desired.qty - existing.qty,
                sentQty: existing.sentQty,
              },
            };
          }),
          ...removedItems.map((existing) => ({
            tenantId: ctx.tenantId,
            orderId: id,
            actor: ctx,
            type: OrderEventType.ITEM_REMOVED,
            metadata: {
              productId: existing.productId,
              name: existing.name,
              priceCOP: existing.priceCOP,
              previousQty: existing.qty,
              newQty: 0,
              deltaQty: -existing.qty,
            },
          })),
        ],
        tx,
      );
    }, ORDER_TX_OPTIONS);

    return this.findOne(ctx, id);
  }

  async sendToKitchen(ctx: TenantContext, id: string) {
    const assertStart = performance.now();
    const order = await this.assertOpenOrder(id, ctx.tenantId);
    RequestMetricsStore.recordTiming(
      'orders.sendToKitchen.assertOpenOrder',
      performance.now() - assertStart,
    );

    const pendingItems = order.items.filter((i) => i.qty > i.sentQty);
    if (pendingItems.length === 0)
      throw new UnprocessableEntityException(
        'No pending items to send to kitchen',
      );

    const txStart = performance.now();
    const ticket = await this.prisma.$transaction(async (tx) => {
      const newTicket = await tx.kitchenTicket.create({
        data: {
          tenantId: ctx.tenantId,
          orderId: id,
          status: 'PENDING',
          sentAt: new Date(),
          items: {
            create: pendingItems.map((i) => ({
              productId: i.productId,
              lineKey: i.lineKey,
              name: i.name,
              qty: i.qty - i.sentQty,
              notes: i.notes ?? null,
              additions: i.additions ?? Prisma.DbNull,
              modifiers: i.modifiers ?? Prisma.DbNull,
              comboComponents: i.comboComponents ?? Prisma.DbNull,
            })),
          },
        },
        include: { items: true },
      });

      await this.consumeStockForItems(tx, ctx, id, pendingItems, {
        allowNegative: false,
      });

      // Marcar como enviados los ítems pendientes.
      for (const item of pendingItems) {
        await tx.orderItem.update({
          where: { id: item.id },
          data: { sentQty: item.qty },
        });
      }

      await this.orderEvents.record(
        {
          tenantId: ctx.tenantId,
          orderId: id,
          actor: ctx,
          type: OrderEventType.SENT_TO_KITCHEN,
          ticketId: newTicket.id,
          metadata: {
            ticketId: newTicket.id,
            items: pendingItems.map((item) => ({
              productId: item.productId,
              name: item.name,
              qty: item.qty - item.sentQty,
              previousSentQty: item.sentQty,
              newSentQty: item.qty,
            })),
          },
        },
        tx,
      );

      return newTicket;
    }, ORDER_TX_OPTIONS);
    RequestMetricsStore.recordTiming(
      'orders.sendToKitchen.transaction',
      performance.now() - txStart,
    );

    // Comanda a cocina (best-effort: la impresión nunca bloquea el flujo).
    const printStart = performance.now();
    await this.emitKitchenTicketPrint(ctx, order.tableId, ticket);
    RequestMetricsStore.recordTiming(
      'orders.sendToKitchen.print',
      performance.now() - printStart,
    );

    this.events.emit(KITCHEN_TICKET_UPDATED, {
      tenantId: ctx.tenantId,
      branchId: ctx.branchId,
      ticket: {
        id: ticket.id,
        orderId: ticket.orderId,
        tableId: order.tableId,
        status: ticket.status,
        priority: ticket.priority,
        sentAt: ticket.sentAt.getTime(),
        readyAt: ticket.readyAt?.getTime() ?? null,
        servedAt: ticket.servedAt?.getTime() ?? null,
        items: ticket.items.map((i) => ({
          id: i.id,
          productId: i.productId,
          name: i.name,
          qty: i.qty,
        })),
      },
    } satisfies KitchenTicketUpdatedEvent);

    // Push por rol a cocina (best-effort: nunca bloquea el flujo del POS).
    const itemCount = ticket.items.reduce((sum, i) => sum + i.qty, 0);
    void this.notifications
      .dispatch({
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        vertical: 'restaurant',
        type: 'order.kitchen.new',
        title: 'Nueva comanda',
        body: `${itemCount} ${itemCount === 1 ? 'ítem enviado' : 'ítems enviados'} a cocina.`,
        url: '/kitchen',
        payload: { orderId: id, ticketId: ticket.id },
        excludeUserId: ctx.userId,
      })
      .catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.warn(`Kitchen notification dispatch failed: ${message}`);
      });

    return ticket;
  }

  // Cancela un envío a cocina NO entregado: quita de la orden los ítems de ese
  // envío (no se cobran), restaura el stock que se había consumido, anula el
  // ticket y cancela su comanda en cola. Permite manejar errores/cambios sin
  // tener que anular la orden completa.
  async cancelKitchenTicket(
    ctx: TenantContext,
    ticketId: string,
    dto: CancelKitchenTicketDto,
  ) {
    const ticket = await this.prisma.kitchenTicket.findFirst({
      where: { id: ticketId, tenantId: ctx.tenantId },
      include: { items: true },
    });
    if (!ticket)
      throw new NotFoundException(`Kitchen ticket ${ticketId} not found`);
    if (ticket.status === 'SERVED') {
      throw new UnprocessableEntityException(
        'No se puede cancelar un envío ya entregado a la mesa',
      );
    }

    const order = await this.assertOpenOrder(ticket.orderId, ctx.tenantId);

    // Recetas de los productos del envío, para restaurar stock. Un combo
    // devuelve lo de sus componentes (foto copiada a la comanda).
    const sourcesByTicketItem = new Map(
      ticket.items.map((ti) => [ti.id, this.recipeSourcesOf(ti)]),
    );
    const productIds = [
      ...new Set(
        [...sourcesByTicketItem.values()].flat().map((src) => src.productId),
      ),
    ];
    const recipeLines = await this.prisma.recipeLine.findMany({
      where: {
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        productId: { in: productIds },
      },
      include: { ingredient: true },
    });
    const linesByProduct = new Map<string, typeof recipeLines>();
    for (const line of recipeLines) {
      const arr = linesByProduct.get(line.productId);
      if (arr) arr.push(line);
      else linesByProduct.set(line.productId, [line]);
    }

    // Reversa EXACTA del consumo de `sendToKitchen`, pero sumando al stock.
    const stockBalances = new Map<string, number>();
    const ingredientById = new Map<
      string,
      (typeof recipeLines)[number]['ingredient']
    >();
    const movements: Prisma.StockMovementCreateManyInput[] = [];
    for (const ti of ticket.items) {
      const lines = (sourcesByTicketItem.get(ti.id) ?? []).flatMap((src) =>
        (linesByProduct.get(src.productId) ?? []).map((line) => ({
          line,
          perUnit: src.qty,
        })),
      );
      for (const { line, perUnit } of lines) {
        ingredientById.set(line.ingredientId, line.ingredient);
        const usableRatio = 1 - line.ingredient.technicalWastePercentage / 100;
        if (usableRatio <= 0) continue;
        const netRequiredInRecipeUnit = convertUnitQuantity(
          line.quantity * perUnit * ti.qty,
          line.unit,
          line.ingredient.recipeUnit,
          line.ingredient,
        );
        const grossRequiredInPurchaseUnit = convertUnitQuantity(
          netRequiredInRecipeUnit / usableRatio,
          line.ingredient.recipeUnit,
          line.ingredient.purchaseUnit,
          line.ingredient,
        );
        const previousStock =
          stockBalances.get(line.ingredientId) ?? line.ingredient.currentStock;
        const newStock = previousStock + grossRequiredInPurchaseUnit;
        stockBalances.set(line.ingredientId, newStock);
        movements.push({
          tenantId: ctx.tenantId,
          branchId: ctx.branchId,
          ingredientId: line.ingredientId,
          type: 'CANCELLATION_RETURN',
          quantity: grossRequiredInPurchaseUnit,
          previousStock,
          newStock,
          orderId: ticket.orderId,
          notes: `Reversa por envío cancelado (${ti.name})`,
          createdBy: ctx.userId,
          createdByName: dto.byUserName ?? ctx.name,
        });
      }
    }

    await this.prisma.$transaction(async (tx) => {
      // 1) Quitar de la orden los ítems del envío (no se cobran). Llavea por
      //    lineKey; cae a productId por compatibilidad.
      for (const ti of ticket.items) {
        const orderItem =
          order.items.find((o) => o.lineKey === ti.lineKey) ??
          order.items.find((o) => o.productId === ti.productId);
        if (!orderItem) continue;
        const newQty = orderItem.qty - ti.qty;
        const newSentQty = Math.max(0, orderItem.sentQty - ti.qty);
        if (newQty <= 0) {
          await tx.orderItem.delete({ where: { id: orderItem.id } });
        } else {
          await tx.orderItem.update({
            where: { id: orderItem.id },
            data: { qty: newQty, sentQty: newSentQty },
          });
        }
      }

      // 2) Restaurar stock.
      if (movements.length > 0) {
        await tx.stockMovement.createMany({ data: movements });
      }
      for (const [ingredientId, newStock] of stockBalances) {
        const ingredient = ingredientById.get(ingredientId)!;
        const usableRatio = 1 - ingredient.technicalWastePercentage / 100;
        const netUsableQuantity =
          convertUnitQuantity(
            newStock,
            ingredient.purchaseUnit,
            ingredient.recipeUnit,
            ingredient,
          ) * usableRatio;
        await tx.ingredient.update({
          where: { id: ingredientId },
          data: {
            currentStock: newStock,
            grossStockQuantity: newStock,
            netUsableQuantity,
            netUnitCost:
              netUsableQuantity > 0
                ? ingredient.totalPurchaseCost / netUsableQuantity
                : 0,
          },
        });
      }

      // 3) Anular el ticket (sus ítems caen por cascade).
      await tx.kitchenTicket.delete({ where: { id: ticket.id } });

      // 4) Cancelar la comanda de ese envío si sigue EN COLA (documentId
      //    `KITCHEN-<ticketId>`), para que el agente no la imprima.
      await tx.printJob.updateMany({
        where: {
          tenantId: ctx.tenantId,
          branchId: ctx.branchId,
          documentId: `KITCHEN-${ticket.id}`,
          status: 'QUEUED',
        },
        data: { status: 'FAILED', lastError: 'Envío cancelado' },
      });

      // 5) Bitácora: un ITEM_REMOVED por ítem del envío.
      await this.orderEvents.recordMany(
        ticket.items.map((ti) => ({
          tenantId: ctx.tenantId,
          orderId: ticket.orderId,
          actor: ctx,
          type: OrderEventType.ITEM_REMOVED,
          metadata: {
            productId: ti.productId,
            name: ti.name,
            previousQty: ti.qty,
            newQty: 0,
            deltaQty: -ti.qty,
            reason: dto.reason ?? 'Envío cancelado',
            ticketId: ticket.id,
            byUserName: dto.byUserName ?? ctx.name ?? null,
          },
        })),
        tx,
      );
    }, ORDER_TX_OPTIONS);

    this.events.emit(TABLE_UPDATED, {
      tenantId: ctx.tenantId,
      branchId: ctx.branchId,
      tableId: order.tableId,
      reason: 'kitchen-ticket-cancelled',
    } satisfies TableUpdatedEvent);

    this.events.emit(KITCHEN_TICKET_UPDATED, {
      tenantId: ctx.tenantId,
      branchId: ctx.branchId,
      ticket: {
        id: ticket.id,
        orderId: ticket.orderId,
        tableId: order.tableId,
        status: 'CANCELLED',
        priority: ticket.priority,
        sentAt: ticket.sentAt.getTime(),
        readyAt: ticket.readyAt?.getTime() ?? null,
        servedAt: ticket.servedAt?.getTime() ?? null,
        items: ticket.items.map((i) => ({
          id: i.id,
          productId: i.productId,
          name: i.name,
          qty: i.qty,
        })),
      },
    } satisfies KitchenTicketUpdatedEvent);

    return this.findOne(ctx, ticket.orderId);
  }

  // Anula unidades de UN producto ya enviado a cocina, sin entregar y sin
  // pagar (el cliente lo canceló). Funciona aunque la mesa ya tenga pagos de
  // otros productos: esos pagos no se tocan, y al quitar el producto el total
  // vuelve a cuadrar con lo cobrado para poder cerrar.
  async cancelOrderItem(
    ctx: TenantContext,
    orderId: string,
    lineKey: string,
    dto: CancelOrderItemDto,
  ) {
    // Por defecto solo el dueño; el dueño se lo da a otros roles desde Roles y
    // permisos ("Cancelar envío / eliminar producto"). Aplica igual con
    // pantalla de cocina o solo con comandas impresas.
    if (
      !ctx.isRoot &&
      ctx.roleCode !== 'OWNER' &&
      !ctx.permissions.has('restaurant:orders:cancel-item')
    ) {
      throw new ForbiddenException(
        'No tienes permiso para anular productos enviados. Pídeselo al dueño del negocio.',
      );
    }

    const order = await this.assertOpenOrder(orderId, ctx.tenantId);
    const orderItem = order.items.find((i) => i.lineKey === lineKey);
    if (!orderItem) {
      throw new NotFoundException('Ese producto ya no está en la orden');
    }
    const qty = dto.qty;

    const [tickets, paymentSplits] = await Promise.all([
      this.prisma.kitchenTicket.findMany({
        where: { orderId, tenantId: ctx.tenantId },
        include: { items: true },
        orderBy: { sentAt: 'desc' },
      }),
      this.prisma.paymentSplit.findMany({
        where: { orderId, tenantId: ctx.tenantId },
        include: { items: true },
      }),
    ]);

    // Lo pagado se registra por producto (no por línea): lo que queda sin
    // pagar de ese producto es lo único que se puede anular.
    const paidQty = paymentSplits
      .flatMap((ps) => ps.items)
      .filter((si) => si.productId === orderItem.productId)
      .reduce((sum, si) => sum + si.qty, 0);
    const productQty = order.items
      .filter((i) => i.productId === orderItem.productId)
      .reduce((sum, i) => sum + i.qty, 0);
    const unpaidQty = Math.max(0, productQty - paidQty);

    // Unidades enviadas de esta línea que siguen sin llegar a la mesa.
    const lineTicketItems = tickets.flatMap((t) =>
      t.items
        .filter((ti) => ti.lineKey === lineKey)
        .map((ti) => ({
          ticket: t,
          ti,
          open: t.status === 'SERVED' ? 0 : Math.max(0, ti.qty - ti.servedQty),
        })),
    );
    const undeliveredQty = Math.min(
      orderItem.sentQty,
      lineTicketItems.reduce((sum, x) => sum + x.open, 0),
    );

    const cancellable = Math.min(undeliveredQty, unpaidQty);
    if (qty > cancellable) {
      const why =
        undeliveredQty < qty
          ? `solo ${undeliveredQty} sin entregar`
          : `solo ${unpaidQty} sin pagar`;
      throw new UnprocessableEntityException(
        `No se pueden anular ${qty} de ${orderItem.name}: hay ${why}.`,
      );
    }

    const restoreStock = dto.restoreStock !== false;
    const byUserName = dto.byUserName ?? ctx.name ?? null;

    // Insumos a devolver (misma conversión que sendToKitchen, al revés).
    const movements: Prisma.StockMovementCreateManyInput[] = [];
    const stockBalances = new Map<string, number>();
    const ingredientById = new Map<string, any>();
    if (restoreStock) {
      // Un combo devuelve lo de sus componentes × cantidad.
      const sources = this.recipeSourcesOf(orderItem);
      const perUnitByProduct = new Map(
        sources.map((src) => [src.productId, src.qty]),
      );
      const recipeLines = await this.prisma.recipeLine.findMany({
        where: {
          tenantId: ctx.tenantId,
          branchId: ctx.branchId,
          productId: { in: [...perUnitByProduct.keys()] },
        },
        include: { ingredient: true },
      });
      for (const line of recipeLines) {
        ingredientById.set(line.ingredientId, line.ingredient);
        const usableRatio = 1 - line.ingredient.technicalWastePercentage / 100;
        if (usableRatio <= 0) continue;
        const perUnit = perUnitByProduct.get(line.productId) ?? 1;
        const net = convertUnitQuantity(
          line.quantity * perUnit * qty,
          line.unit,
          line.ingredient.recipeUnit,
          line.ingredient,
        );
        const gross = convertUnitQuantity(
          net / usableRatio,
          line.ingredient.recipeUnit,
          line.ingredient.purchaseUnit,
          line.ingredient,
        );
        const previousStock =
          stockBalances.get(line.ingredientId) ?? line.ingredient.currentStock;
        const newStock = previousStock + gross;
        stockBalances.set(line.ingredientId, newStock);
        movements.push({
          tenantId: ctx.tenantId,
          branchId: ctx.branchId,
          ingredientId: line.ingredientId,
          type: 'CANCELLATION_RETURN',
          quantity: gross,
          previousStock,
          newStock,
          orderId,
          notes: `Reversa por producto anulado (${orderItem.name})`,
          createdBy: ctx.userId,
          createdByName: byUserName,
        });
      }
    }

    const touchedTicketIds = new Set<string>();
    const deletedTicketIds: string[] = [];

    await this.prisma.$transaction(async (tx) => {
      // 1) Bajar la comanda: del envío más reciente hacia atrás.
      let left = qty;
      for (const { ticket, ti, open } of lineTicketItems) {
        if (left <= 0) break;
        if (open <= 0) continue;
        const take = Math.min(open, left);
        left -= take;
        touchedTicketIds.add(ticket.id);
        const newQty = ti.qty - take;
        if (newQty <= 0) {
          await tx.kitchenTicketItem.delete({ where: { id: ti.id } });
        } else {
          await tx.kitchenTicketItem.update({
            where: { id: ti.id },
            data: { qty: newQty, servedQty: Math.min(ti.servedQty, newQty) },
          });
        }
      }

      // 2) Comandas que quedaron vacías se eliminan; las que quedaron con todo
      //    entregado pasan a SERVED.
      for (const ticketId of touchedTicketIds) {
        const remaining = await tx.kitchenTicketItem.findMany({
          where: { ticketId },
        });
        if (remaining.length === 0) {
          await tx.kitchenTicket.delete({ where: { id: ticketId } });
          deletedTicketIds.push(ticketId);
          await tx.printJob.updateMany({
            where: {
              tenantId: ctx.tenantId,
              branchId: ctx.branchId,
              documentId: `KITCHEN-${ticketId}`,
              status: 'QUEUED',
            },
            data: { status: 'FAILED', lastError: 'Producto anulado' },
          });
        } else if (remaining.every((r) => r.servedQty >= r.qty)) {
          await tx.kitchenTicket.update({
            where: { id: ticketId },
            data: { status: 'SERVED', servedAt: new Date() },
          });
        }
      }

      // 3) Bajar la línea de la orden (no se cobra).
      const newQty = orderItem.qty - qty;
      if (newQty <= 0) {
        await tx.orderItem.delete({ where: { id: orderItem.id } });
      } else {
        await tx.orderItem.update({
          where: { id: orderItem.id },
          data: { qty: newQty, sentQty: Math.max(0, orderItem.sentQty - qty) },
        });
      }

      // 4) Devolver insumos.
      if (movements.length > 0) {
        await tx.stockMovement.createMany({ data: movements });
      }
      for (const [ingredientId, newStock] of stockBalances) {
        const ingredient = ingredientById.get(ingredientId);
        const usableRatio = 1 - ingredient.technicalWastePercentage / 100;
        const netUsableQuantity =
          convertUnitQuantity(
            newStock,
            ingredient.purchaseUnit,
            ingredient.recipeUnit,
            ingredient,
          ) * usableRatio;
        await tx.ingredient.update({
          where: { id: ingredientId },
          data: {
            currentStock: newStock,
            grossStockQuantity: newStock,
            netUsableQuantity,
            netUnitCost:
              netUsableQuantity > 0
                ? ingredient.totalPurchaseCost / netUsableQuantity
                : 0,
          },
        });
      }

      // 5) Bitácora con motivo y quién lo anuló.
      await this.orderEvents.recordMany(
        [
          {
            tenantId: ctx.tenantId,
            orderId,
            actor: ctx,
            type: OrderEventType.ITEM_REMOVED,
            metadata: {
              productId: orderItem.productId,
              lineKey,
              name: orderItem.name,
              previousQty: orderItem.qty,
              newQty: Math.max(0, newQty),
              deltaQty: -qty,
              reason: dto.reason.trim(),
              cancelledAfterKitchen: true,
              stockRestored: restoreStock,
              byUserName,
            },
          },
        ],
        tx,
      );
    }, ORDER_TX_OPTIONS);

    this.events.emit(TABLE_UPDATED, {
      tenantId: ctx.tenantId,
      branchId: ctx.branchId,
      tableId: order.tableId,
      reason: 'order-item-cancelled',
    } satisfies TableUpdatedEvent);

    for (const ticketId of touchedTicketIds) {
      const deleted = deletedTicketIds.includes(ticketId);
      const fresh = deleted
        ? null
        : await this.prisma.kitchenTicket.findUnique({
            where: { id: ticketId },
            include: { items: true },
          });
      const original = tickets.find((t) => t.id === ticketId)!;
      const t = fresh ?? original;
      this.events.emit(KITCHEN_TICKET_UPDATED, {
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        ticket: {
          id: t.id,
          orderId,
          tableId: order.tableId,
          status: deleted ? 'CANCELLED' : t.status,
          priority: t.priority,
          sentAt: t.sentAt.getTime(),
          readyAt: t.readyAt?.getTime() ?? null,
          servedAt: t.servedAt?.getTime() ?? null,
          items: t.items.map((i) => ({
            id: i.id,
            productId: i.productId,
            name: i.name,
            qty: i.qty,
          })),
        },
      } satisfies KitchenTicketUpdatedEvent);
    }

    return this.findOne(ctx, orderId);
  }

  async requestPayment(
    ctx: TenantContext,
    id: string,
    dto: RegisterPaymentDto,
  ) {
    const order = await this.assertOpenOrder(id, ctx.tenantId);
    const totalContributions = dto.contributions.reduce(
      (sum, c) => sum + c.amount,
      0,
    );
    if (totalContributions !== dto.totalCOP) {
      throw new UnprocessableEntityException(
        'Payment contributions must equal totalCOP',
      );
    }
    const isService = dto.contributions.some(
      (c) => c.method === SERVICE_METHOD,
    );
    // Registrar una cuenta sin cobrarla la saca de la caja: solo el dueño.
    if (isService && !ctx.isRoot && ctx.roleCode !== 'OWNER') {
      throw new ForbiddenException(
        'Solo el dueño puede marcar una cuenta como servicio.',
      );
    }
    if (
      isService &&
      dto.contributions.some((c) => c.method !== SERVICE_METHOD)
    ) {
      throw new UnprocessableEntityException(
        'Un servicio no se mezcla con otros medios: divide la cuenta y cobra el resto aparte',
      );
    }
    const totalItems = dto.items.reduce(
      (sum, item) => sum + item.priceCOP * item.qty,
      0,
    );
    const discountCOP = dto.discount?.amountCOP ?? 0;
    if (totalItems !== dto.totalCOP + discountCOP) {
      throw new UnprocessableEntityException(
        discountCOP > 0
          ? 'Los productos menos el descuento deben dar el total cobrado'
          : 'Payment items total must equal totalCOP',
      );
    }
    const discount = dto.discount
      ? await this.validateManualDiscount(ctx, order, dto, totalItems)
      : null;

    // Un pago mayor a lo que falta se aceptaba aquí y recién fallaba al cerrar,
    // con el cobro ya registrado y la mesa trabada. Lo pagado incluye los
    // descuentos ya dados: también cubren productos.
    const paid = await this.prisma.paymentSplit.aggregate({
      where: { orderId: id, tenantId: ctx.tenantId },
      _sum: { totalCOP: true, discountCOP: true },
    });
    const pendingCOP =
      order.items.reduce((sum, item) => sum + item.priceCOP * item.qty, 0) -
      (paid._sum.totalCOP ?? 0) -
      (paid._sum.discountCOP ?? 0);
    if (dto.totalCOP + discountCOP > pendingCOP) {
      const cop = (n: number) => `$${n.toLocaleString('es-CO')}`;
      throw new UnprocessableEntityException(
        `El cobro (${cop(dto.totalCOP)}) es mayor que lo que falta por pagar (${cop(Math.max(0, pendingCOP))}). Cierra la ventana de cobro y vuelve a abrirla.`,
      );
    }

    const paymentNote =
      (isService ? dto.serviceNote : dto.note)?.trim() || undefined;
    const contributions = this.normalizePaymentContributions(dto.contributions);
    // El costo viaja del OrderItem al PaymentSplitItem: el split es la unidad de
    // ingreso que lee finanzas, así que el costo tiene que ir con él.
    const costByProduct = new Map<string, number>();
    for (const item of order.items) {
      if (item.unitCostCOP !== null && !costByProduct.has(item.productId)) {
        costByProduct.set(item.productId, item.unitCostCOP);
      }
    }
    const items = this.normalizePaymentItems(dto.items, costByProduct);

    await this.prisma.$transaction(async (tx) => {
      await tx.paymentSplit.create({
        data: {
          tenantId: ctx.tenantId,
          orderId: id,
          totalCOP: dto.totalCOP,
          ...(discount && {
            discountCOP: discount.amountCOP,
            discountPct: discount.pct,
            discountReason: discount.reasonLabel,
            discountedByUserId: ctx.userId,
          }),
          contributions: {
            create: contributions,
          },
          items: {
            create: items,
          },
        },
      });

      await tx.restaurantTable.update({
        where: { id: order.tableId },
        data: { status: 'PAYMENT' },
      });

      await this.orderEvents.record(
        {
          tenantId: ctx.tenantId,
          orderId: id,
          actor: ctx,
          type: OrderEventType.PAYMENT_REQUESTED,
          metadata: {
            totalCOP: dto.totalCOP,
            contributions,
          },
        },
        tx,
      );
      await this.orderEvents.record(
        {
          tenantId: ctx.tenantId,
          orderId: id,
          actor: ctx,
          type: OrderEventType.PAYMENT_REGISTERED,
          note: isService
            ? ['Servicio (no se cobró)', dto.serviceNote?.trim()]
                .filter(Boolean)
                .join(': ')
            : paymentNote,
          metadata: {
            totalCOP: dto.totalCOP,
            contributions,
            items,
            ...(paymentNote ? { paymentNote } : {}),
            ...(discount ? { discountCOP: discount.amountCOP } : {}),
          },
        },
        tx,
      );
      if (discount) {
        // Traza: quién, cuánto, por qué y qué descuentos traía ya la cuenta.
        await this.orderEvents.record(
          {
            tenantId: ctx.tenantId,
            orderId: id,
            actor: ctx,
            type: OrderEventType.DISCOUNT_APPLIED,
            note: discount.summary,
            metadata: {
              discountCOP: discount.amountCOP,
              discountPct: discount.pct,
              reason: discount.reason,
              reasonLabel: discount.reasonLabel,
              subtotalCOP: totalItems,
              totalCOP: dto.totalCOP,
              confirmedPriorDiscounts: discount.priorDiscounts.length > 0,
              priorDiscounts:
                discount.priorDiscounts as unknown as Prisma.InputJsonValue,
            },
          },
          tx,
        );
      }
    }, ORDER_TX_OPTIONS);

    this.events.emit(TABLE_UPDATED, {
      tenantId: ctx.tenantId,
      branchId: ctx.branchId,
      tableId: order.tableId,
      reason: 'payment-requested',
    } satisfies TableUpdatedEvent);

    return this.findOne(ctx, id);
  }

  async close(ctx: TenantContext, id: string, dto: CloseOrderDto) {
    const order = await this.assertOpenOrder(id, ctx.tenantId);
    const paymentSplits = await this.prisma.paymentSplit.findMany({
      where: { orderId: id, tenantId: ctx.tenantId },
      include: { contributions: true, items: true },
      orderBy: { paidAt: 'asc' },
    });
    if (paymentSplits.length === 0) {
      throw new UnprocessableEntityException(
        'La orden no tiene pagos registrados: registra el pago antes de cerrar',
      );
    }

    // totalCOP de la orden = lo cobrado neto. Para cuadrar con los productos se
    // suman también los descuentos de caja.
    const totalCOP = paymentSplits.reduce((sum, ps) => sum + ps.totalCOP, 0);
    const discountedCOP = paymentSplits.reduce(
      (sum, ps) => sum + (ps.discountCOP ?? 0),
      0,
    );
    const orderTotalCOP = order.items.reduce(
      (sum, item) => sum + item.priceCOP * item.qty,
      0,
    );
    if (totalCOP + discountedCOP !== orderTotalCOP) {
      // Con los montos: sin ellos el cajero no puede saber si falta cobrar algo
      // o si a la orden se le sumó un ítem después del pago.
      const cop = (n: number) => `$${n.toLocaleString('es-CO')}`;
      throw new UnprocessableEntityException(
        `Los pagos registrados (${cop(totalCOP)}) no coinciden con el total de la orden (${cop(orderTotalCOP)}). Revisa los ítems de la mesa antes de cerrar.`,
      );
    }
    const terminalId = dto.terminalId ?? order.terminalId;

    const closedAt = new Date();
    await this.prisma.$transaction(async (tx) => {
      // Lo que se cobra sin haber pasado por cocina también sale del inventario
      // (ver consumeStockForItems). Se relee dentro de la transacción para no
      // descontar dos veces si un envío a cocina entra en el mismo instante.
      const items = await tx.orderItem.findMany({ where: { orderId: id } });
      const pendingItems = items.filter((i) => i.qty > i.sentQty);
      const unitCostByItemId = await this.consumeStockForItems(
        tx,
        ctx,
        id,
        pendingItems,
        { allowNegative: true, noteSuffix: ' (al cobrar)' },
      );
      for (const item of pendingItems) {
        await tx.orderItem.update({
          where: { id: item.id },
          data: { sentQty: item.qty },
        });
      }

      // Costo de la orden: suma de los costos congelados al consumir el
      // insumo. Se deja en null si NINGÚN ítem tiene costo — null es "no
      // sabemos", y esa distinción es la que permite a finanzas reportar
      // cobertura en vez de inventar un margen sobre un costo cero.
      const costed = items
        .map((i) => ({
          qty: i.qty,
          unitCostCOP: i.unitCostCOP ?? unitCostByItemId.get(i.id) ?? null,
        }))
        .filter((i) => i.unitCostCOP !== null);
      const costCOP =
        costed.length > 0
          ? costed.reduce((sum, i) => sum + i.unitCostCOP! * i.qty, 0)
          : null;

      await tx.order.update({
        where: { id },
        data: {
          status: 'CLOSED',
          closedAt,
          totalCOP,
          costCOP,
          terminalId,
        },
      });

      await tx.restaurantTable.update({
        where: { id: order.tableId },
        data: { status: 'AVAILABLE' },
      });

      await this.orderEvents.record(
        {
          tenantId: ctx.tenantId,
          orderId: id,
          actor: ctx,
          type: OrderEventType.CLOSED,
          at: closedAt,
          metadata: {
            totalCOP,
            terminalId: terminalId ?? null,
            cashSessionId: dto.cashSessionId ?? null,
            paymentSplitIds: paymentSplits.map((split) => split.id),
            // Ítems que no pasaron por cocina y descontaron inventario al cobrar.
            consumedOnClose: pendingItems.map((item) => ({
              productId: item.productId,
              name: item.name,
              qty: item.qty - item.sentQty,
            })),
          },
        },
        tx,
      );
    }, ORDER_TX_OPTIONS);

    // ── Post-cierre (best-effort: no debe romper la venta) ──────────────────
    // 1) Movimiento de caja SALE (si hay sesión abierta para el terminal).
    let cashSessionId: string | null = null;
    try {
      cashSessionId = await this.recordCashSale(
        ctx,
        terminalId,
        dto.cashSessionId,
        paymentSplits.flatMap((split) =>
          split.contributions
            // Lo servido sin cobrar no entró al cajón.
            .filter((c) => c.method !== SERVICE_METHOD)
            .map((c) => ({ method: c.method, amount: c.amount })),
        ),
        id,
      );
    } catch {
      cashSessionId = null;
    }

    // 2) Recibo compartible. NO se encola para imprimir: el POS ya manda el recibo
    // de cada pago al cobrar, y este segundo (con otro id) saldría repetido.
    let receiptUrl: string | null = null;
    try {
      const fullOrder = await this.prisma.order.findUnique({
        where: { id },
        include: {
          items: true,
          table: { select: { code: true } },
          waiter: { select: { name: true } },
          tenant: { select: { name: true, documentId: true } },
          paymentSplits: { include: { contributions: true, items: true } },
        },
      });
      if (fullOrder) {
        const receipt = await this.receipts.createForOrder(fullOrder);
        receiptUrl = receipt.url;
      }
    } catch {
      // El front puede recuperar el recibo vía /sales/:id o /receipts/share.
    }

    this.events.emit(ORDER_CLOSED, {
      tenantId: ctx.tenantId,
      branchId: ctx.branchId,
      orderId: id,
      tableId: order.tableId,
      totalCOP,
    } satisfies OrderClosedEvent);

    this.events.emit(TABLE_UPDATED, {
      tenantId: ctx.tenantId,
      branchId: ctx.branchId,
      tableId: order.tableId,
      reason: 'order-closed',
    } satisfies TableUpdatedEvent);

    return {
      id,
      status: 'CLOSED',
      paymentSplits,
      cashSessionId,
      receiptUrl,
    };
  }

  async voidOrder(ctx: TenantContext, id: string, dto: VoidOrderDto) {
    const order = await this.assertOpenOrder(id, ctx.tenantId);
    const paymentCount = await this.prisma.paymentSplit.count({
      where: { orderId: id, tenantId: ctx.tenantId },
    });
    if (paymentCount > 0) {
      throw new UnprocessableEntityException(
        'Cannot void an order with registered payments',
      );
    }

    const voidedAt = new Date();
    const voidType = dto.voidType ?? 'other';
    let restoredStockMovements = 0;
    await this.prisma.$transaction(async (tx) => {
      // Mesa sin productos: lo que alcanzó a ir a cocina ya se anuló uno por uno y
      // ahí se decidió si el insumo volvía. Devolverlo otra vez inflaría el stock.
      if (order.items.length > 0) {
        restoredStockMovements = await this.restoreConsumedStock(
          tx,
          ctx,
          id,
          dto.byUserName ?? ctx.name,
        );
      }

      await tx.order.update({
        where: { id },
        data: {
          status: 'VOIDED',
          closedAt: voidedAt,
          totalCOP: 0,
        },
      });

      await tx.restaurantTable.update({
        where: { id: order.tableId },
        data: { status: 'AVAILABLE' },
      });

      await this.orderEvents.record(
        {
          tenantId: ctx.tenantId,
          orderId: id,
          actor: ctx,
          type: 'VOIDED' as OrderEventType,
          at: voidedAt,
          note: dto.reason,
          metadata: {
            voidType,
            byUserId: ctx.userId ?? null,
            byUserName: dto.byUserName ?? null,
            originalTotalCOP: order.items.reduce(
              (sum, item) => sum + item.priceCOP * item.qty,
              0,
            ),
            items: order.items.map((item) => ({
              productId: item.productId,
              name: item.name,
              qty: item.qty,
              priceCOP: item.priceCOP,
            })),
            restoredStockMovements,
          },
        },
        tx,
      );

      if (voidType === 'claim') {
        await tx.orderClaim.create({
          data: {
            tenantId: ctx.tenantId,
            orderId: id,
            description: dto.reason,
            severity: 'MEDIUM',
            byUserId: ctx.userId ?? null,
            byUserName: dto.byUserName ?? null,
          },
        });
      }
    }, ORDER_TX_OPTIONS);

    this.events.emit(TABLE_UPDATED, {
      tenantId: ctx.tenantId,
      branchId: ctx.branchId,
      tableId: order.tableId,
      reason: 'order-voided',
    } satisfies TableUpdatedEvent);

    return {
      id,
      status: 'VOIDED',
      voidType,
      reason: dto.reason,
      affectsFinance: false,
      affectsCash: false,
      affectsInventory: false,
      restoredStockMovements,
    };
  }

  /**
   * Anula una venta YA COBRADA Y CERRADA. Solo el dueño, con motivo obligatorio.
   *
   * - La orden queda VOIDED: sale de Ventas, y Finanzas deja de contar sus pagos
   *   (los pagos se conservan como registro; el filtro está en finance.service).
   * - El inventario que consumió vuelve (VOID_REVERSAL), igual que anular mesa.
   * - Caja: si el turno donde entró la venta sigue abierto, se registra la
   *   devolución (REFUND) por medio de pago, así el arqueo cuadra. Si ese turno ya
   *   se cerró, no se toca (el arqueo de ese día ya pasó) y se avisa.
   * - Queda en la bitácora (evento VOIDED con el detalle y quién lo hizo).
   */
  async voidClosedOrder(ctx: TenantContext, id: string, dto: VoidOrderDto) {
    if (!ctx.isRoot && ctx.roleCode !== 'OWNER') {
      throw new ForbiddenException(
        'Solo el dueño puede anular una venta cerrada.',
      );
    }
    const order = await this.prisma.order.findFirst({
      where: {
        id,
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        status: 'CLOSED',
      },
      include: {
        items: true,
        paymentSplits: { include: { contributions: true } },
      },
    });
    if (!order) {
      throw new NotFoundException(
        'La venta no existe, no es de esta sede o ya estaba anulada.',
      );
    }

    const voidedAt = new Date();
    const voidType = dto.voidType ?? 'other';
    const byName = dto.byUserName ?? ctx.name;
    const paidCOP = order.paymentSplits.reduce(
      (sum, ps) => sum + ps.totalCOP,
      0,
    );
    let restoredStockMovements = 0;

    await this.prisma.$transaction(async (tx) => {
      restoredStockMovements = await this.restoreConsumedStock(
        tx,
        ctx,
        id,
        byName,
      );

      // Solo cambia el estado: closedAt, totales y pagos quedan como registro.
      await tx.order.update({ where: { id }, data: { status: 'VOIDED' } });

      await this.orderEvents.record(
        {
          tenantId: ctx.tenantId,
          orderId: id,
          actor: ctx,
          type: 'VOIDED' as OrderEventType,
          at: voidedAt,
          note: dto.reason,
          metadata: {
            voidType,
            wasClosed: true,
            byUserId: ctx.userId ?? null,
            byUserName: byName ?? null,
            originalTotalCOP: order.totalCOP,
            paidCOP,
            closedAt: order.closedAt?.toISOString() ?? null,
            paymentSplitIds: order.paymentSplits.map((ps) => ps.id),
            items: order.items.map((item) => ({
              productId: item.productId,
              name: item.name,
              qty: item.qty,
              priceCOP: item.priceCOP,
            })),
            restoredStockMovements,
          },
        },
        tx,
      );

      if (voidType === 'claim') {
        await tx.orderClaim.create({
          data: {
            tenantId: ctx.tenantId,
            orderId: id,
            description: dto.reason,
            severity: 'MEDIUM',
            byUserId: ctx.userId ?? null,
            byUserName: byName ?? null,
          },
        });
      }
    }, ORDER_TX_OPTIONS);

    // Caja: devolución en el turno donde entró la venta, si sigue abierto.
    let cashRefunded = false;
    let cashSessionClosed = false;
    try {
      const saleMovements = await this.prisma.cashMovement.findMany({
        where: {
          type: CashMovementType.SALE,
          reference: id,
          session: { tenantId: ctx.tenantId, branchId: ctx.branchId },
        },
        include: { session: { select: { id: true, status: true } } },
      });
      const open = saleMovements.filter((m) => m.session.status === 'OPEN');
      cashSessionClosed = saleMovements.some(
        (m) => m.session.status !== 'OPEN',
      );
      if (open.length > 0) {
        await this.prisma.cashMovement.createMany({
          data: open.map((m) => ({
            sessionId: m.sessionId,
            type: CashMovementType.REFUND,
            method: m.method,
            amount: m.amount,
            reference: id,
            createdByUserId: ctx.userId,
          })),
        });
        cashRefunded = true;
      }
    } catch {
      // La anulación ya quedó; la caja se puede ajustar a mano si esto falla.
    }

    // Que el agente / relevo no imprima nada pendiente de esta orden.
    try {
      await this.printJobs.cancelByOrder(ctx, id, 'Venta anulada');
    } catch {
      /* best-effort */
    }

    return {
      id,
      status: 'VOIDED',
      voidType,
      reason: dto.reason,
      paidCOP,
      restoredStockMovements,
      cashRefunded,
      cashSessionClosed,
    };
  }

  /**
   * Descuento manual en caja (F2B): plan Premium + interruptor del dueño +
   * permiso. Si la cuenta ya trae promociones o combos, exige que el cajero haya
   * confirmado el aviso (409 ORDER_HAS_DISCOUNTS con el detalle si no).
   */
  private async validateManualDiscount(
    ctx: TenantContext,
    order: { items: Array<{ name: string; qty: number; priceCOP: number; listPriceCOP: number | null; promotionName: string | null; comboComponents: Prisma.JsonValue | null }> },
    dto: RegisterPaymentDto,
    subtotalCOP: number,
  ) {
    const discount = dto.discount!;
    if (dto.contributions.some((c) => c.method === SERVICE_METHOD)) {
      throw new UnprocessableEntityException(
        'Un servicio ya vale $0: no lleva descuento.',
      );
    }
    if (
      !this.restaurantSettings ||
      !(await this.restaurantSettings.discountAvailable(ctx.tenantId))
    ) {
      throw new ForbiddenException({
        code: 'PLAN_FEATURE_NOT_INCLUDED',
        feature: 'manualDiscount',
        message:
          'El descuento en caja no está activo: es del plan Premium y el dueño lo enciende en Ajustes.',
      });
    }
    if (!canApplyDiscount(ctx)) {
      throw new ForbiddenException(
        'Solo el dueño o quien tenga permiso puede aplicar descuentos.',
      );
    }
    // TODO(tope-por-rol): aquí iría el máximo de descuento por rol si se pide
    // (un valor más en el rol; payment_splits no cambia). Hoy basta el permiso.
    if (discount.amountCOP > subtotalCOP) {
      throw new UnprocessableEntityException(
        'El descuento no puede ser mayor que lo que se cobra.',
      );
    }
    const step = PRICE_ROUNDING.COP;
    if (dto.totalCOP % step !== 0) {
      throw new UnprocessableEntityException(
        `Con descuento, el total a cobrar debe quedar en múltiplos de $${step}.`,
      );
    }
    if (discount.reason === 'other' && !discount.reasonNote?.trim()) {
      throw new UnprocessableEntityException('Escribe el motivo del descuento.');
    }

    const priorDiscounts = order.items.flatMap((item): PriorDiscount[] => {
      if (item.listPriceCOP != null && item.listPriceCOP > item.priceCOP) {
        return [
          {
            kind: 'promotion',
            name: item.name,
            promotionName: item.promotionName,
            qty: item.qty,
            savingCOP: (item.listPriceCOP - item.priceCOP) * item.qty,
          },
        ];
      }
      if (item.comboComponents != null) {
        return [
          { kind: 'combo', name: item.name, promotionName: null, qty: item.qty, savingCOP: null },
        ];
      }
      return [];
    });
    if (priorDiscounts.length > 0 && !discount.confirmedPriorDiscounts) {
      throw new ConflictException({
        code: 'ORDER_HAS_DISCOUNTS',
        message: 'Esta cuenta ya tiene descuentos. Confirma si quieres agregar uno más.',
        priorDiscounts,
      });
    }

    const reasonLabel =
      discount.reason === 'other'
        ? discount.reasonNote!.trim()
        : DISCOUNT_REASON_LABELS[discount.reason];
    const pct =
      discount.pct ?? Math.round((discount.amountCOP / subtotalCOP) * 10_000) / 100;
    const cop = (n: number) => `$${n.toLocaleString('es-CO')}`;
    const priorSaving = priorDiscounts.reduce((sum, d) => sum + (d.savingCOP ?? 0), 0);
    const summary = [
      `Descuento de ${cop(discount.amountCOP)} (${pct.toLocaleString('es-CO')} %)`,
      reasonLabel,
      priorDiscounts.length > 0
        ? `ya tenía ${priorDiscounts.map((d) => (d.kind === 'combo' ? `combo ${d.name}` : `${d.promotionName ?? 'promoción'}`)).join(', ')}${priorSaving > 0 ? ` −${cop(priorSaving)}` : ''}`
        : null,
    ]
      .filter(Boolean)
      .join(' · ');

    return {
      amountCOP: discount.amountCOP,
      pct,
      reason: discount.reason,
      reasonLabel,
      priorDiscounts,
      summary,
    };
  }

  private normalizePaymentContributions(
    contributions: RegisterPaymentDto['contributions'],
  ) {
    const byMethod = new Map<
      string,
      {
        method: string;
        amount: number;
        cardType: string | null;
        cashReceived: number | null;
        cashChange: number | null;
      }
    >();
    for (const contribution of contributions) {
      const existing = byMethod.get(contribution.method);
      if (existing) {
        existing.amount += contribution.amount;
        existing.cardType ??= contribution.cardType ?? null;
        if (contribution.cashReceived != null) {
          existing.cashReceived =
            (existing.cashReceived ?? 0) + contribution.cashReceived;
        }
        if (contribution.cashChange != null) {
          existing.cashChange =
            (existing.cashChange ?? 0) + contribution.cashChange;
        }
      } else {
        byMethod.set(contribution.method, {
          method: contribution.method,
          amount: contribution.amount,
          cardType: contribution.cardType ?? null,
          cashReceived: contribution.cashReceived ?? null,
          cashChange: contribution.cashChange ?? null,
        });
      }
    }
    return [...byMethod.values()];
  }

  /**
   * Agrupa las líneas de pago por producto (PaymentSplitItem es único por
   * splitId+productId) y les adjunta el costo congelado del OrderItem.
   *
   * `costByProduct` viene de la orden: varias líneas del mismo producto con
   * notas distintas comparten receta, así que basta el primer costo no nulo.
   */
  private normalizePaymentItems(
    items: RegisterPaymentDto['items'],
    costByProduct?: Map<string, number>,
  ) {
    const byProduct = new Map<
      string,
      {
        productId: string;
        name: string;
        qty: number;
        priceCOP: number;
        unitCostCOP: number | null;
      }
    >();
    for (const item of items) {
      const existing = byProduct.get(item.productId);
      if (existing) {
        existing.qty += item.qty;
      } else {
        byProduct.set(item.productId, {
          ...item,
          unitCostCOP: costByProduct?.get(item.productId) ?? null,
        });
      }
    }
    return [...byProduct.values()];
  }

  /**
   * Descuenta del inventario las unidades pendientes (`qty - sentQty`) de los
   * ítems según su receta, y congela el costo de receta de los que aún no lo
   * tienen. Devuelve el costo unitario por ítem para quien lo necesite.
   *
   * Lo usan dos caminos, y los dos tienen que descontar:
   * - Enviar a cocina (`allowNegative: false`): si no alcanza el insumo, no sale
   *   la comanda — todavía no se preparó nada.
   * - Cobrar (`allowNegative: true`): lo que se cobra sin haber pasado por
   *   cocina (bebidas, empaque, venta de mostrador, o algo que se sumó después
   *   del último envío) ya se entregó. Antes no descontaba nada y el inventario
   *   quedaba por encima del físico (Ruta 43, dic-2026: ~1 de cada 4 unidades
   *   cobradas en una semana). Al cobrar no se bloquea por falta de stock: la
   *   venta ya ocurrió, y un saldo negativo es la señal honesta de que el conteo
   *   está desfasado.
   */
  private async consumeStockForItems(
    tx: Prisma.TransactionClient,
    ctx: TenantContext,
    orderId: string,
    pendingItems: Array<{
      id: string;
      productId: string;
      name: string;
      qty: number;
      sentQty: number;
      unitCostCOP: number | null;
      comboComponents?: Prisma.JsonValue | null;
    }>,
    options: { allowNegative: boolean; noteSuffix?: string },
  ): Promise<Map<string, number>> {
    const unitCostByItemId = new Map<string, number>();
    if (pendingItems.length === 0) return unitCostByItemId;

    // De qué recetas sale cada línea: la suya, o en un combo las de sus
    // componentes × cantidad, según la foto guardada al venderlo.
    const sourcesByItemId = new Map(
      pendingItems.map((item) => [item.id, this.recipeSourcesOf(item)]),
    );

    // Una sola query para TODAS las recetas de los productos pendientes
    // (antes era un findMany por ítem → N round-trips a la DB).
    const pendingProductIds = [
      ...new Set(
        [...sourcesByItemId.values()].flat().map((src) => src.productId),
      ),
    ];
    const recipeLines = await tx.recipeLine.findMany({
      where: {
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        productId: { in: pendingProductIds },
      },
      include: { ingredient: true },
    });
    const linesByProduct = new Map<string, typeof recipeLines>();
    for (const line of recipeLines) {
      const arr = linesByProduct.get(line.productId);
      if (arr) arr.push(line);
      else linesByProduct.set(line.productId, [line]);
    }

    // Cálculo del consumo de stock en memoria (sin tocar la DB). Los saldos
    // se encadenan por ingrediente; las escrituras se hacen en lote al final.
    const stockBalances = new Map<string, number>();
    const ingredientById = new Map<
      string,
      (typeof recipeLines)[number]['ingredient']
    >();
    const movements: Prisma.StockMovementCreateManyInput[] = [];

    for (const item of pendingItems) {
      const itemQty = item.qty - item.sentQty;
      if (itemQty <= 0) continue;
      const lines = (sourcesByItemId.get(item.id) ?? []).flatMap((src) =>
        (linesByProduct.get(src.productId) ?? []).map((line) => ({
          line,
          perUnit: src.qty,
        })),
      );
      for (const { line, perUnit } of lines) {
        ingredientById.set(line.ingredientId, line.ingredient);

        const netRequiredInRecipeUnit = convertUnitQuantity(
          line.quantity * perUnit * itemQty,
          line.unit,
          line.ingredient.recipeUnit,
          line.ingredient,
        );
        const usableRatio = 1 - line.ingredient.technicalWastePercentage / 100;
        if (usableRatio <= 0) {
          throw new UnprocessableEntityException(
            `Invalid waste percentage for ingredient ${line.ingredient.name}`,
          );
        }

        const grossRequiredInRecipeUnit = netRequiredInRecipeUnit / usableRatio;
        const grossRequiredInPurchaseUnit = convertUnitQuantity(
          grossRequiredInRecipeUnit,
          line.ingredient.recipeUnit,
          line.ingredient.purchaseUnit,
          line.ingredient,
        );
        const previousStock =
          stockBalances.get(line.ingredientId) ?? line.ingredient.currentStock;
        const newStock = previousStock - grossRequiredInPurchaseUnit;

        if (newStock < 0 && !options.allowNegative) {
          const round = (n: number) => Math.round(n * 10000) / 10000;
          const grossPerUnit = grossRequiredInPurchaseUnit / itemQty;
          const maxPreparables =
            grossPerUnit > 0 ? Math.floor(previousStock / grossPerUnit) : 0;
          throw new UnprocessableEntityException({
            statusCode: 422,
            error: 'Unprocessable Entity',
            message: `Insufficient stock for ingredient ${line.ingredient.name}`,
            stock: {
              ingredientId: line.ingredientId,
              ingredientName: line.ingredient.name,
              available: round(previousStock),
              requested: round(grossRequiredInPurchaseUnit),
              unit: line.ingredient.purchaseUnit,
              maxPreparables,
            },
          });
        }

        stockBalances.set(line.ingredientId, newStock);
        movements.push({
          tenantId: ctx.tenantId,
          branchId: ctx.branchId,
          ingredientId: line.ingredientId,
          type: 'CONSUMPTION',
          quantity: -grossRequiredInPurchaseUnit,
          previousStock,
          newStock,
          orderId,
          notes: `Auto consumption for ${item.name}${options.noteSuffix ?? ''}`,
          createdBy: ctx.userId,
          createdByName: ctx.name,
        });
      }
    }

    // Costo de receta congelado por ítem. Se calcula aquí porque `recipeLines`
    // ya está en memoria (cero queries de lectura extra) y porque este es el
    // momento en que el insumo se consume de verdad.
    //
    // Los ítems se agrupan por costo para escribirlos con un `updateMany` por
    // valor distinto en vez de uno por ítem: esta transacción está optimizada a
    // propósito para no hacer N round-trips y no se va a regresar por esto.
    //
    // Best-effort: un fallo de costeo no puede impedir que salga la comanda.
    const itemIdsByCost = new Map<number, string[]>();
    for (const item of pendingItems) {
      if (item.unitCostCOP !== null) continue; // ya costeado en un envío previo
      try {
        // En un combo, el costo de una unidad es la suma de sus componentes.
        const lines = (sourcesByItemId.get(item.id) ?? []).flatMap((src) =>
          (linesByProduct.get(src.productId) ?? []).map((line) => ({
            line: { ...line, quantity: line.quantity * src.qty },
            ingredient: line.ingredient,
          })),
        );
        const unitCostCOP = productUnitCostCOP(lines);
        if (unitCostCOP === null) continue; // sin receta → queda null, no 0
        unitCostByItemId.set(item.id, unitCostCOP);
        const bucket = itemIdsByCost.get(unitCostCOP);
        if (bucket) bucket.push(item.id);
        else itemIdsByCost.set(unitCostCOP, [item.id]);
      } catch (error) {
        this.logger.warn(
          `No se pudo costear el ítem ${item.id} (${item.name}): ${
            error instanceof Error ? error.message : 'error desconocido'
          }`,
        );
      }
    }
    for (const [unitCostCOP, ids] of itemIdsByCost) {
      await tx.orderItem.updateMany({
        where: { id: { in: ids } },
        data: { unitCostCOP },
      });
    }

    // Movimientos de stock en un solo insert.
    if (movements.length > 0) {
      await tx.stockMovement.createMany({ data: movements });
    }

    // Un update por ingrediente distinto con su saldo final.
    //
    // Vender NO cambia el costo unitario: sale valor y unidades en la misma
    // proporción. Antes aquí se dividía `totalPurchaseCost` (que nunca bajaba)
    // por el stock restante, y el costo se inflaba con cada venta.
    for (const [ingredientId, newStock] of stockBalances) {
      const ingredient = ingredientById.get(ingredientId)!;
      const valuation = valueIngredientAt(ingredient, newStock);

      await tx.ingredient.update({
        where: { id: ingredientId },
        data: {
          currentStock: newStock,
          grossStockQuantity: newStock,
          netUsableQuantity: valuation.netUsableQuantity,
          totalPurchaseCost: valuation.totalPurchaseCost,
          grossUnitCost: valuation.grossUnitCost,
          netUnitCost: valuation.netUnitCost,
        },
      });
    }

    return unitCostByItemId;
  }

  /**
   * Devuelve al inventario lo que la orden consumió (movimientos CONSUMPTION) con
   * un VOID_REVERSAL por movimiento. Lo usan anular mesa abierta y anular venta
   * cerrada. Devuelve cuántos movimientos revirtió.
   */
  private async restoreConsumedStock(
    tx: Prisma.TransactionClient,
    ctx: TenantContext,
    id: string,
    byName: string,
  ): Promise<number> {
    const consumedMovements = await tx.stockMovement.findMany({
      where: {
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        orderId: id,
        type: 'CONSUMPTION',
      },
      include: { ingredient: true },
      orderBy: { createdAt: 'asc' },
    });
    const stockBalances = new Map<string, number>();
    const ingredientById = new Map<
      string,
      (typeof consumedMovements)[number]['ingredient']
    >();
    const reversalMovements: Prisma.StockMovementCreateManyInput[] = [];

    for (const movement of consumedMovements) {
      if (movement.quantity >= 0) continue;
      const restoreQuantity = Math.abs(movement.quantity);
      const previousStock =
        stockBalances.get(movement.ingredientId) ??
        movement.ingredient.currentStock;
      const newStock = previousStock + restoreQuantity;

      stockBalances.set(movement.ingredientId, newStock);
      ingredientById.set(movement.ingredientId, movement.ingredient);
      reversalMovements.push({
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        ingredientId: movement.ingredientId,
        type: 'VOID_REVERSAL',
        quantity: restoreQuantity,
        previousStock,
        newStock,
        orderId: id,
        notes: `Reversal for voided order ${id}`,
        createdBy: ctx.userId,
        createdByName: byName,
      });
    }

    if (reversalMovements.length > 0) {
      await tx.stockMovement.createMany({ data: reversalMovements });
    }

    // El stock vuelve a entrar al costo vigente (no trae precio propio: es una
    // reversión, no una compra), así que el costo unitario no se mueve.
    for (const [ingredientId, newStock] of stockBalances) {
      const ingredient = ingredientById.get(ingredientId)!;
      const valuation = valueIngredientAt(ingredient, newStock);

      await tx.ingredient.update({
        where: { id: ingredientId },
        data: {
          currentStock: newStock,
          grossStockQuantity: newStock,
          netUsableQuantity: valuation.netUsableQuantity,
          totalPurchaseCost: valuation.totalPurchaseCost,
          grossUnitCost: valuation.grossUnitCost,
          netUnitCost: valuation.netUnitCost,
        },
      });
    }

    return reversalMovements.length;
  }

  private async recordCashSale(
    ctx: TenantContext,
    terminalId: string | null | undefined,
    cashSessionId: string | null | undefined,
    contributions: Array<{ method: string; amount: number }>,
    orderId: string,
  ) {
    const session = cashSessionId
      ? await this.prisma.cashSession.findFirst({
          where: {
            id: cashSessionId,
            tenantId: ctx.tenantId,
            branchId: ctx.branchId,
            status: 'OPEN',
          },
        })
      : await this.prisma.cashSession.findFirst({
          where: {
            tenantId: ctx.tenantId,
            branchId: ctx.branchId,
            status: 'OPEN',
            ...(terminalId ? { terminalId } : {}),
          },
          orderBy: { openedAt: 'desc' },
        });

    if (!session) return null;

    await this.prisma.cashMovement.createMany({
      data: contributions.map((c) => ({
        sessionId: session.id,
        type: CashMovementType.SALE,
        method: c.method,
        amount: c.amount,
        reference: orderId,
        createdByUserId: ctx.userId,
      })),
    });
    return session.id;
  }

  /** Comanda de cocina best-effort: nunca propaga errores al flujo de orden. */
  private async emitKitchenTicketPrint(
    ctx: TenantContext,
    tableId: string,
    ticket: {
      id: string;
      orderId: string;
      sentAt: Date;
      priority: string;
      items: Array<{
        name: string;
        qty: number;
        notes?: string | null;
        additions?: Prisma.JsonValue;
        modifiers?: Prisma.JsonValue;
        comboComponents?: Prisma.JsonValue;
      }>;
    },
  ) {
    try {
      const table = await this.prisma.restaurantTable.findUnique({
        where: { id: tableId },
        select: { code: true },
      });
      const document = this.printingDocs.buildKitchenTicket({
        ticketId: ticket.id,
        orderId: ticket.orderId,
        tenantId: ctx.tenantId,
        tableCode: table?.code ?? null,
        priority: ticket.priority,
        sentAt: ticket.sentAt,
        items: ticket.items.map((i) => ({
          name: i.name,
          qty: i.qty,
          notes: i.notes ?? null,
          additions: this.asStringArray(i.additions),
          modifiers: this.asModifierLabels(i.modifiers),
          comboComponents: comboComponentLabels(i.comboComponents, i.qty),
        })),
      });
      await this.printJobs.enqueue({
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        createdByUserId: ctx.userId,
        document,
      });
    } catch {
      // sin impresora / error de driver → el front usa preview.
    }
  }

  // Identidad de línea: el frontend manda `lineKey`; si un cliente viejo no lo
  // envía, caemos al `productId` (comportamiento previo, un producto = una línea).
  private lineKeyOf(item: { lineKey?: string; productId: string }): string {
    return item.lineKey ?? item.productId;
  }

  /** Recetas de las que sale una línea: la del producto o las de los componentes del combo. */
  private recipeSourcesOf(item: {
    productId: string;
    comboComponents?: Prisma.JsonValue | null;
  }): Array<{ productId: string; qty: number }> {
    const components = parseComboComponents(item.comboComponents);
    if (components.length === 0) return [{ productId: item.productId, qty: 1 }];
    return components.map((c) => ({ productId: c.productId, qty: c.qty }));
  }

  /** Foto de los componentes de un combo para la línea; DbNull si es producto normal. */
  private comboSnapshot(
    product: ProductWithComboComponents,
  ): Prisma.InputJsonValue | typeof Prisma.DbNull {
    if (product.kind !== PRODUCT_KIND.COMBO) return Prisma.DbNull;
    const snapshot: ComboComponentSnapshot[] = product.comboItems.map((c) => ({
      productId: c.componentProductId,
      name: c.component.name,
      qty: c.qty,
    }));
    return snapshot as unknown as Prisma.InputJsonValue;
  }

  /**
   * Un combo solo se vende si el plan lo incluye y si ninguno de sus componentes
   * fue borrado. Agotado no bloquea aquí, igual que un producto normal: eso lo
   * muestra la carta.
   */
  private async assertCombosSellable(
    ctx: TenantContext,
    products: ProductWithComboComponents[],
  ) {
    const combos = products.filter((p) => p.kind === PRODUCT_KIND.COMBO);
    if (combos.length === 0) return;

    const tenant = await this.prisma.tenant.findUnique({
      where: { id: ctx.tenantId },
      select: { plan: true, featureOverrides: true },
    });
    const allowed =
      !!tenant &&
      !!resolveFeatureValue(
        tenant.plan,
        'combos',
        tenant.featureOverrides as FeatureOverrides | null,
      );
    if (!allowed) {
      throw new ForbiddenException({
        code: 'PLAN_FEATURE_NOT_INCLUDED',
        feature: 'combos',
        message: 'Tu plan actual no incluye combos.',
      });
    }
    for (const combo of combos) {
      const missing = combo.comboItems.find((c) => c.component.deletedAt);
      if (combo.comboItems.length === 0 || missing) {
        throw new UnprocessableEntityException(
          `El combo "${combo.name}" no se puede vender: ${
            missing
              ? `"${missing.component.name}" ya no está en la carta`
              : 'no tiene productos'
          }. Edítalo en Combos y promociones.`,
        );
      }
    }
  }

  /**
   * Precio con promoción de los productos de las líneas nuevas. Se calcula aquí,
   * no se confía en el que manda el POS: el frontend solo lo muestra.
   */
  private async promotionPrices(
    ctx: TenantContext,
    products: { id: string; categoryId: string | null; priceCOP: number }[],
  ): Promise<Map<string, PromotionPrice>> {
    if (!this.promotions || products.length === 0) return new Map();
    const context = await this.promotions.pricingContext(
      ctx.tenantId,
      ctx.branchId,
    );
    return this.promotions.priceProducts(context, products);
  }

  // Datos de opciones + precio a persistir para un ítem.
  // - Sin promoción: el precio nunca baja del maestro del producto; sí admite
  //   recargos de opciones que envía el frontend.
  // - Con promoción: precio de la promoción + recargos positivos de las opciones,
  //   y la línea guarda el precio normal y qué promoción aplicó.
  private itemOptionData(
    item: OrderItemDto,
    masterPriceCOP: number,
    promo?: PromotionPrice,
  ) {
    const notes = item.notes?.trim();
    const additions =
      item.additions?.map((a) => a.trim()).filter(Boolean) ?? [];
    const modifiers = item.modifiers ?? [];
    const surchargeCOP = modifiers.reduce(
      (sum, m) => sum + Math.max(0, Math.round(m.priceDeltaCOP ?? 0)),
      0,
    );
    return {
      lineKey: this.lineKeyOf(item),
      priceCOP: promo
        ? promo.priceCOP + surchargeCOP
        : Math.max(masterPriceCOP, item.priceCOP ?? masterPriceCOP),
      listPriceCOP: promo ? masterPriceCOP : null,
      promotionId: promo ? promo.applied.map((p) => p.id).join(',') : null,
      promotionName: promo
        ? promo.applied.map((p) => p.name).join(' + ')
        : null,
      notes: notes && notes.length > 0 ? notes : null,
      additions: additions.length > 0 ? additions : Prisma.DbNull,
      modifiers:
        modifiers.length > 0
          ? (modifiers as unknown as Prisma.InputJsonValue)
          : Prisma.DbNull,
    };
  }

  // Normaliza el JSON `additions` (string[]) para impresión.
  private asStringArray(value: Prisma.JsonValue | undefined): string[] {
    return Array.isArray(value)
      ? value.filter((v): v is string => typeof v === 'string')
      : [];
  }

  // Normaliza el JSON `modifiers` a etiquetas legibles para la comanda.
  private asModifierLabels(value: Prisma.JsonValue | undefined): string[] {
    if (!Array.isArray(value)) return [];
    return value
      .map((m) =>
        m && typeof m === 'object' && 'label' in m
          ? String((m as { label: unknown }).label ?? '')
          : '',
      )
      .filter(Boolean);
  }

  private async assertOpenOrder(id: string, tenantId: string) {
    const order = await this.prisma.order.findFirst({
      where: { id, tenantId },
      include: { items: true },
    });
    if (!order) throw new NotFoundException(`Order ${id} not found`);
    if (order.status !== 'OPEN')
      throw new UnprocessableEntityException('Order is not open');
    return order;
  }

  private mapOrder(order: any) {
    return {
      ...order,
      createdAt: order.createdAt.getTime(),
      closedAt: order.closedAt?.getTime() ?? null,
      totalCOP: order.items?.reduce(
        (sum: number, i: any) => sum + i.priceCOP * i.qty,
        0,
      ),
      kitchenTickets: order.kitchenTickets?.map((kt: any) => ({
        ...kt,
        sentAt: kt.sentAt.getTime(),
        readyAt: kt.readyAt?.getTime() ?? null,
        servedAt: kt.servedAt?.getTime() ?? null,
      })),
      paymentSplits: order.paymentSplits?.map((ps: any) => ({
        ...ps,
        paidAt: ps.paidAt.getTime(),
      })),
    };
  }
}
