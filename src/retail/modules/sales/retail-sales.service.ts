import { randomUUID } from 'node:crypto';
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import {
  Prisma,
  RetailDeliveryStatus,
  RetailPaymentMethod,
  RetailPaymentStatus,
  RetailSaleEventKind,
  RetailSaleType,
} from '@prisma/client';
import { TenantContext } from '../../../auth/types/tenant-context.interface';
import { PrismaService } from '../../../prisma/prisma.service';
import { NotificationDispatcherService } from '../../../notifications/notification-dispatcher.service';
import {
  costingCostCOP,
  weightedAverageCost,
} from '../../shared/retail-costing';
import { RetailTenantHelper } from '../../shared/retail-tenant.helper';
import {
  allocateOut,
  applySignedDelta,
} from '../../shared/retail-stock-locations';
import {
  buildAllocations,
  LotPick,
  LotTake,
  readAllocations,
  splitAllocations,
} from '../../shared/retail-stock-lots';
import {
  CO_UTC_OFFSET,
  calendarDayCO,
  clockTimeCO,
  formatCOP,
} from '../../../common/date.util';
import {
  formatFeePct,
  freezeTerms,
  syncFinancingFeeExpense,
} from '../../shared/retail-financing';
import {
  CreateGroupPaymentDto,
  CreateRetailSaleDto,
  CreateRetailSaleNoteDto,
  CreateRetailSalePaymentDto,
  DeliverRetailSaleDto,
  PaymentAllocationDto,
  PayRetailSaleDto,
  SetPaymentAllocationsDto,
  UpdateRetailSaleCustomerDto,
  UpdateRetailSaleDateDto,
  UpdateRetailSaleItemsDto,
  VoidRetailSalePaymentDto,
  VoidRetailSaleDto,
  VoidRetailSaleReturnDto,
} from './dto/retail-sale.dto';
import { releaseSaleCommissions } from '../../shared/retail-commissions';
import {
  AllocationSale,
  splitSalePayments,
  validateAllocations,
} from '../../shared/retail-payment-allocation';
import {
  CAPTURE_CHANNEL_LABEL,
  CaptureOrigin,
} from '../../../common/capture-origin';

/** 'YYYY-MM-DD' suelto, sin hora. */
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Cómo se nombra cada medio en el histórico. Va acá y no en la pantalla porque
 * el resumen del evento se congela escrito: si el nombre lo pusiera el frontend,
 * un histórico viejo cambiaría de texto al cambiar la pantalla.
 */
const PAYMENT_METHOD_LABEL: Record<RetailPaymentMethod, string> = {
  CASH: 'efectivo',
  CARD: 'tarjeta',
  TRANSFER: 'transferencia',
  MIXED: 'mixto',
  OTHER: 'otro medio',
  FINANCING: 'financiación',
};

/**
 * Clave de agrupación de stock: producto, y valor cuando el producto reparte.
 * Se serializa a string porque `Map` compara por identidad y una tupla no sirve
 * como clave.
 */
function stockKey(productId: string, variantId: string | null): string {
  return `${productId}|${variantId ?? ''}`;
}

/**
 * Agrupa las entregas de una línea por aroma, en orden y sin repetir.
 *
 * Una misma línea se entrega en tandas —hoy 2 Arrurú, el jueves 2 más— y el
 * recibo tiene que decir "4 Arrurú", no listar dos veces lo mismo.
 */
function summarizeDeliveredVariants(
  deliveries: Array<{
    saleItemId: string;
    quantity: number;
    variantId: string | null;
    variant: { label: string } | null;
  }>,
  saleItemId: string,
): Array<{ label: string; quantity: number }> {
  const byLabel = new Map<string, number>();
  for (const row of deliveries) {
    if (row.saleItemId !== saleItemId) continue;
    // Sin aroma no hay nada que desglosar: son unidades del producto a secas.
    if (!row.variantId || !row.variant) continue;
    byLabel.set(
      row.variant.label,
      (byLabel.get(row.variant.label) ?? 0) + row.quantity,
    );
  }
  return [...byLabel.entries()].map(([label, quantity]) => ({
    label,
    quantity,
  }));
}

function splitStockKey(key: string): {
  productId: string;
  variantId: string | null;
} {
  const [productId, variantId] = key.split('|');
  return { productId, variantId: variantId || null };
}

/**
 * Todo lo que necesita una venta para viajar al frontend.
 *
 * `shipments` trae UN envío y solo el que sigue vivo: es lo que deja que la
 * bandeja de entregas diga "esta venta va en el paquete EN-000003" sin una
 * segunda consulta por cada tarjeta. Una venta pasa por varios envíos a lo largo
 * del tiempo, pero abierto solo puede tener uno a la vez.
 */
const SALE_INCLUDE = {
  // El nombre de la bodega de cada línea: Finanzas agrupa y filtra por bodega.
  items: { include: { location: { select: { name: true } } } },
  // Documento, correo y dirección viajan para la cuenta de cobro: una empresa
  // exige su NIT y su dirección en el soporte, y sin esto habría que pedir la
  // ficha del cliente aparte.
  customer: {
    select: {
      id: true,
      name: true,
      phone: true,
      email: true,
      documentId: true,
      address: true,
      city: true,
    },
  },
  shipments: {
    where: { shipment: { status: { in: ['DRAFT', 'SENT'] as const } } },
    orderBy: { addedAt: 'desc' as const },
    take: 1,
    select: {
      shipment: { select: { id: true, code: true, status: true } },
    },
  },
  // Los abonos viajan con la venta y no en una llamada aparte: la bandeja de
  // cobros necesita decir "abonó 50.000, faltan 250.000" en cada tarjeta, y son
  // pocas filas por venta. Los anulados VIENEN TAMBIÉN —el histórico no se
  // filtra— y la pantalla los muestra tachados.
  // Con sus asignaciones a productos: de ahí sale lo pagado por línea.
  payments: {
    orderBy: [{ paidAt: 'asc' as const }, { id: 'asc' as const }],
    include: {
      allocations: { select: { saleItemId: true, amountCOP: true } },
    },
  },
  // QUÉ AROMA SE ENTREGÓ DE CADA LÍNEA.
  //
  // En una venta con entrega pendiente el cliente compra "11 unidades" y de
  // cuáles son se decide en cada entrega, así que el aroma NO está en la línea
  // de la venta (`variantLabel` queda en NULL) sino en estas filas. Sin ellas,
  // el ticket y la factura de un mayorista dicen "11× Mantequilla Corporal" y
  // no hay forma de saber que fueron 2 Arrurú, 2 Maracuyá, 1 Vainilla…, que es
  // justo lo que el cliente necesita ver en su recibo.
  //
  // Casi ninguna venta tiene filas acá —las de mostrador salen enteras al
  // cobrarse— así que el listado no engorda por esto.
  deliveries: {
    orderBy: { deliveredAt: 'asc' as const },
    select: {
      saleItemId: true,
      quantity: true,
      variantId: true,
      variant: { select: { label: true } },
    },
  },
  // La ganancia del vendedor y lo que ya se descontó: la cuenta del cliente y el
  // estado de cuenta la muestran por venta.
  commission: { include: { discounts: { select: { amountCOP: true } } } },
  commissionDiscounts: { select: { amountCOP: true } },
} satisfies Prisma.RetailSaleInclude;

type SaleWithItems = Prisma.RetailSaleGetPayload<{
  include: typeof SALE_INCLUDE;
}>;

@Injectable()
export class RetailSalesService {
  private readonly logger = new Logger(RetailSalesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantHelper: RetailTenantHelper,
    private readonly notifications: NotificationDispatcherService,
  ) {}

  async listSales(
    ctx: TenantContext,
    filters: {
      from?: string;
      to?: string;
      limit?: number;
      saleType?: RetailSaleType;
      deliveryStatus?: RetailDeliveryStatus;
      /**
       * 'OPEN' = todo lo que no está cobrado completo. Existe porque con abonos
       * "por cobrar" dejó de ser un solo estado: filtrar por 'PENDING' escondería
       * justo las ventas a medio pagar, que son las que hay que ir a cobrar.
       */
      paymentStatus?: RetailPaymentStatus | 'OPEN';
      /**
       * Medio de pago del ABONO, no el anotado en la venta.
       *
       * `retailSale.paymentMethod` es lo que se eligió en el mostrador al
       * cerrar, y en una venta fiada esa es una suposición: la plata puede
       * haber entrado meses después por transferencia. La pregunta que hace el
       * dueño —"¿cuáles ventas me entraron en efectivo?"— se responde sobre los
       * abonos, que es la misma base con la que el resumen arma
       * `byPaymentMethod`. Si no, el filtro y el desglose de la misma pantalla
       * dirían cosas distintas.
       */
      paymentMethod?: RetailPaymentMethod;
      search?: string;
      /** Ventas con al menos una línea que salió de esa bodega. */
      locationId?: string;
      /** Solo las ventas de este cliente (estado de cuenta). */
      customerId?: string;
    } = {},
  ) {
    await this.tenantHelper.assertRetailTenant(ctx.tenantId);
    const sales = await this.prisma.retailSale.findMany({
      where: {
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        ...(filters.customerId ? { customerId: filters.customerId } : {}),
        ...this.searchWhere(filters.search),
        ...(filters.saleType ? { saleType: filters.saleType } : {}),
        ...locationWhere(filters.locationId),
        ...(filters.paymentMethod
          ? {
              payments: {
                some: { method: filters.paymentMethod, voidedAt: null },
              },
            }
          : {}),
        ...(filters.deliveryStatus
          ? { deliveryStatus: filters.deliveryStatus }
          : {}),
        ...(filters.paymentStatus
          ? {
              paymentStatus:
                filters.paymentStatus === 'OPEN'
                  ? { not: 'PAID' as const }
                  : filters.paymentStatus,
            }
          : {}),
        ...this.soldAtRange(filters.from, filters.to),
      },
      orderBy: { soldAt: 'desc' },
      take: Math.min(filters.limit ?? 100, 500),
      include: {
        ...SALE_INCLUDE,
      },
    });
    return sales.map((sale) => this.toSaleDto(sale));
  }

  /**
   * Quién debe y cuánto, sin acotar a un período.
   *
   * "¿Quién me debe?" no es una pregunta de rango: la venta fiada de marzo
   * sigue debiéndose en septiembre. Por eso aquí no hay `from`/`to`, a
   * diferencia de `getSummary`, cuyo `pendingPayment` mira solo el rango
   * consultado.
   *
   * Mismas reglas de deuda que `getSummary`: solo ventas COMPLETED que no están
   * cobradas del todo, y el saldo es `totalCOP - paidCOP`. Sin `branchId` suma
   * todo el tenant, que es lo que significa "en Bella Chic" para quien pregunta.
   */
  async pendingPaymentByCustomer(
    ctx: TenantContext,
    opts: { branchId?: string } = {},
  ) {
    await this.tenantHelper.assertRetailTenant(ctx.tenantId);
    const open = await this.prisma.retailSale.findMany({
      where: {
        tenantId: ctx.tenantId,
        ...(opts.branchId ? { branchId: opts.branchId } : {}),
        status: 'COMPLETED',
        paymentStatus: { not: 'PAID' },
      },
      select: {
        totalCOP: true,
        paidCOP: true,
        customerId: true,
        customer: { select: { name: true } },
      },
    });

    // Las ventas de mostrador no tienen cliente. Van aparte y no inventan un
    // nombre: son deuda real, pero nadie a quien llamar.
    const byCustomer = new Map<
      string,
      { name: string; amountCOP: number; salesCount: number }
    >();
    let unidentifiedCOP = 0;
    let unidentifiedSales = 0;
    let totalCOP = 0;

    for (const sale of open) {
      const balance = Math.max(0, sale.totalCOP - sale.paidCOP);
      if (balance === 0) continue;
      totalCOP += balance;
      if (!sale.customerId) {
        unidentifiedCOP += balance;
        unidentifiedSales += 1;
        continue;
      }
      const entry = byCustomer.get(sale.customerId) ?? {
        name: sale.customer?.name ?? 'Cliente',
        amountCOP: 0,
        salesCount: 0,
      };
      entry.amountCOP += balance;
      entry.salesCount += 1;
      byCustomer.set(sale.customerId, entry);
    }

    const customers = [...byCustomer.values()].sort(
      (a, b) => b.amountCOP - a.amountCOP,
    );
    return {
      totalCOP,
      salesCount:
        customers.reduce((n, c) => n + c.salesCount, 0) + unidentifiedSales,
      customers,
      unidentified: {
        amountCOP: unidentifiedCOP,
        salesCount: unidentifiedSales,
      },
    };
  }

  /**
   * Qué se vendió más, qué menos, por presentación, y quién compró más.
   *
   * Las devoluciones se RESTAN. Sin eso, el producto que más se devuelve puede
   * salir como el más vendido, que es justo la conclusión contraria a la útil.
   * Se descuentan por `returnedAt` dentro del mismo rango, igual que en
   * `getSummary`, y una devolución anulada no cuenta.
   *
   * `name` y `variantLabel` salen de la línea de venta, no del catálogo: son el
   * snapshot del momento, así que renombrar un producto o un aroma no reescribe
   * el histórico. Un producto renombrado aparece con los dos nombres, y eso es
   * correcto: son dos cosas distintas para quien vendió.
   *
   * Sin `branchId` suma todo el tenant, en una sola consulta por bloque.
   */
  async salesRanking(
    ctx: TenantContext,
    from: string,
    to: string,
    opts: { branchId?: string } = {},
  ) {
    await this.tenantHelper.assertRetailTenant(ctx.tenantId);
    const scope = {
      tenantId: ctx.tenantId,
      ...(opts.branchId ? { branchId: opts.branchId } : {}),
    };

    const [items, returned, sales, catalog] = await Promise.all([
      this.prisma.retailSaleItem.findMany({
        where: {
          sale: {
            ...scope,
            status: 'COMPLETED',
            ...this.soldAtRange(from, to),
          },
        },
        select: {
          productId: true,
          name: true,
          variantLabel: true,
          quantity: true,
          unitPriceCOP: true,
        },
      }),
      this.prisma.retailSaleReturnItem.findMany({
        where: {
          return: {
            ...scope,
            voidedAt: null,
            ...this.returnedAtRange(from, to),
          },
        },
        select: { productId: true, variantLabel: true, quantity: true },
      }),
      this.prisma.retailSale.findMany({
        where: { ...scope, status: 'COMPLETED', ...this.soldAtRange(from, to) },
        select: {
          totalCOP: true,
          customerId: true,
          customer: { select: { name: true } },
        },
      }),
      /**
       * El catálogo activo, para poder contestar QUÉ NO SE VENDIÓ.
       *
       * Quien pregunta "¿cuál se vende menos?" no quiere el último del ranking
       * —ese al menos vendió algo— sino lo que está quieto en la estantería sin
       * mover una sola unidad. Eso no se puede saber mirando las ventas: hay que
       * restarlas del catálogo.
       *
       * Se traen las variantes porque el aroma que nadie pide es tan importante
       * como el producto que nadie pide: es plata detenida igual.
       */
      this.prisma.retailProduct.findMany({
        where: { ...scope, deletedAt: null, isActive: true },
        select: {
          id: true,
          name: true,
          stock: true,
          variants: { select: { label: true, stock: true } },
        },
      }),
    ]);

    const byProduct = new Map<
      string,
      { name: string; units: number; revenueCOP: number }
    >();
    const byVariant = new Map<string, { label: string; units: number }>();
    for (const item of items) {
      const product = byProduct.get(item.productId) ?? {
        name: item.name,
        units: 0,
        revenueCOP: 0,
      };
      product.units += item.quantity;
      product.revenueCOP += item.quantity * item.unitPriceCOP;
      byProduct.set(item.productId, product);

      if (!item.variantLabel) continue;
      const variant = byVariant.get(item.variantLabel) ?? {
        label: item.variantLabel,
        units: 0,
      };
      variant.units += item.quantity;
      byVariant.set(item.variantLabel, variant);
    }

    for (const row of returned) {
      const product = byProduct.get(row.productId);
      if (product) product.units -= row.quantity;
      if (!row.variantLabel) continue;
      const variant = byVariant.get(row.variantLabel);
      if (variant) variant.units -= row.quantity;
    }

    const byCustomer = new Map<
      string,
      { name: string; salesCount: number; totalCOP: number }
    >();
    let counterSales = 0;
    for (const sale of sales) {
      if (!sale.customerId) {
        counterSales += 1;
        continue;
      }
      const entry = byCustomer.get(sale.customerId) ?? {
        name: sale.customer?.name ?? 'Cliente',
        salesCount: 0,
        totalCOP: 0,
      };
      entry.salesCount += 1;
      entry.totalCOP += sale.totalCOP;
      byCustomer.set(sale.customerId, entry);
    }

    // Un producto que quedó en cero o negativo tras las devoluciones no es "el
    // menos vendido": no se vendió. Se saca del ranking y se cuenta aparte.
    const sold = [...byProduct.values()].filter((p) => p.units > 0);

    // ── Lo que NO se movió ───────────────────────────────────────────────────
    // Se resuelve por nombre y no por id: el ranking agrupa por `productId` pero
    // las variantes solo traen su etiqueta congelada, y comparar etiquetas es lo
    // único que funciona para las dos.
    const soldProductIds = new Set(
      [...byProduct.entries()].filter(([, p]) => p.units > 0).map(([id]) => id),
    );
    const soldVariantLabels = new Set(
      [...byVariant.entries()]
        .filter(([, v]) => v.units > 0)
        .map(([label]) => label),
    );

    const unsoldProducts = catalog
      .filter((product) => !soldProductIds.has(product.id))
      .map((product) => ({ name: product.name, stock: product.stock }))
      // Primero lo que MÁS quieto está: más unidades sin vender es más plata
      // detenida, y es por donde hay que empezar a mirar.
      .sort((a, b) => b.stock - a.stock);

    const unsoldVariants = catalog
      .flatMap((product) =>
        product.variants
          .filter((variant) => !soldVariantLabels.has(variant.label))
          .map((variant) => ({
            product: product.name,
            label: variant.label,
            stock: variant.stock,
          })),
      )
      .sort((a, b) => b.stock - a.stock);

    return {
      soldProductCount: sold.length,
      products: sold.sort((a, b) => b.units - a.units),
      variants: [...byVariant.values()]
        .filter((v) => v.units > 0)
        .sort((a, b) => b.units - a.units),
      customers: [...byCustomer.values()].sort(
        (a, b) => b.totalCOP - a.totalCOP,
      ),
      counterSales,
      /** Productos activos del catálogo sin una sola unidad vendida en el período. */
      unsoldProducts,
      /** Presentaciones —aromas, tallas, colores— que nadie pidió en el período. */
      unsoldVariants,
    };
  }

  async getSale(ctx: TenantContext, id: string) {
    await this.tenantHelper.assertScopedRecord('retailSale', ctx, id, 'Sale');
    const sale = await this.prisma.retailSale.findUniqueOrThrow({
      where: { id },
      include: {
        ...SALE_INCLUDE,
      },
    });
    return this.toSaleDto(sale);
  }

  /**
   * Totales del día/rango para el dashboard de la tienda.
   *
   * `paymentMethod` acota TODO el resumen a la plata que entró por ese medio.
   * No es un adorno del desglose: la pantalla de Ventas deja filtrar por medio
   * y, sin esto, las tarjetas de arriba seguirían diciendo el total del rango
   * completo encima de una lista ya filtrada — el mismo desfase que ya se
   * corrigió para la búsqueda.
   */
  async getSummary(
    ctx: TenantContext,
    from?: string,
    to?: string,
    saleType?: RetailSaleType,
    paymentMethod?: RetailPaymentMethod,
    /** Solo lo de esa bodega: ventas con al menos una línea que salió de ahí. */
    locationId?: string,
  ) {
    await this.tenantHelper.assertRetailTenant(ctx.tenantId);

    // BASE CAJA DE VERDAD: EL INGRESO SON LOS ABONOS DEL PERÍODO.
    //
    // Una venta de 45.000 abonada 25.000 el 31 de julio y 20.000 el 5 de agosto
    // reparte su ingreso entre esos dos días, que es cuando entró la plata y lo
    // que el dueño cuadra contra la gaveta. Antes se contaba entera el día en que
    // se vendió —o no se contaba, si estaba fiada—, y ninguno de los dos días
    // decía la verdad.
    //
    // Por eso se piden ABONOS y no ventas. Los anulados no cuentan, y los de una
    // venta anulada tampoco: esa plata volvió.
    //
    // Y SE PIDEN POR `settledAt`, NO POR `paidAt`. Con financiación el cliente
    // paga el 10 pero el giro del financiador llega el 18: la venta es del 10 y
    // la plata del 18. Lo que todavía no ha girado tiene `settledAt` en NULL y
    // queda fuera de todo período, en la bandeja "por desembolsar".
    const payments = await this.prisma.retailSalePayment.findMany({
      where: {
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        voidedAt: null,
        ...(paymentMethod ? { method: paymentMethod } : {}),
        ...this.settledAtRange(from, to),
        sale: {
          status: 'COMPLETED',
          ...(saleType ? { saleType } : {}),
          ...locationWhere(locationId),
        },
      },
      include: {
        sale: {
          select: {
            id: true,
            totalCOP: true,
            costCOP: true,
            // El flete viaja dentro del total de la venta, así que entra en el
            // ingreso pero NO es margen: hay que poder restarlo del resultado.
            shippingCOP: true,
            saleType: true,
            items: { select: { quantity: true } },
          },
        },
      },
      orderBy: [{ paidAt: 'asc' }, { id: 'asc' }],
    });
    const recognized = await this.recognizePayments(payments);

    // LO QUE FALTA POR ENTRAR. Se mira sobre las ventas del rango, no sobre los
    // abonos: la pregunta es "de lo que vendí, cuánto me deben", y una venta sin
    // un solo abono no aparecería en la lista de abonos.
    //
    // Lo que se debe es el SALDO, no el total: decir que un pedido de 300.000 con
    // 250.000 abonados son 300.000 por cobrar es tres veces la deuda real.
    //
    // Con un medio de pago filtrado no hay nada que preguntar: lo que no se ha
    // cobrado todavía no tiene medio. Devolverlo igual pondría la deuda entera
    // del rango debajo de unas tarjetas que solo hablan de efectivo.
    const open: Array<{ totalCOP: number; paidCOP: number }> = paymentMethod
      ? []
      : await this.prisma.retailSale.findMany({
          where: {
            tenantId: ctx.tenantId,
            branchId: ctx.branchId,
            status: 'COMPLETED',
            paymentStatus: { not: 'PAID' },
            ...(saleType ? { saleType } : {}),
            ...locationWhere(locationId),
            ...this.soldAtRange(from, to),
          },
          select: { totalCOP: true, paidCOP: true },
        });
    const pendingPayment = {
      salesCount: open.length,
      amountCOP: open.reduce(
        (sum, sale) => sum + Math.max(0, sale.totalCOP - sale.paidCOP),
        0,
      ),
    };

    // DEVOLUCIONES: restan el día en que ocurren, no el de la venta. Se piden
    // por `returnedAt` dentro del mismo rango, así que la venta del 2 sigue
    // contada en el 2 y la devolución del 5 pesa en el 5.
    //
    // Va acá y no solo en el dashboard financiero para que "ventas del día"
    // signifique VENTAS NETAS en las dos pantallas: si una restara y la otra no,
    // habría dos cifras distintas para la misma pregunta.
    //
    // Con un medio de pago filtrado quedan fuera: una devolución no registra
    // por dónde salió la plata, así que restársela al efectivo (o a la
    // transferencia) sería inventarse el dato. El total sin filtro sigue
    // llevándolas, que es donde el número tiene que cuadrar.
    const returns: Prisma.RetailSaleReturnGetPayload<{
      include: { items: true };
    }>[] = paymentMethod
      ? []
      : await this.prisma.retailSaleReturn.findMany({
          where: {
            tenantId: ctx.tenantId,
            branchId: ctx.branchId,
            ...this.returnedAtRange(from, to),
            // Una devolución anulada no resta del período: su mercancía volvió
            // a salir y su plata nunca se movió.
            voidedAt: null,
            ...(locationId ? { sale: locationWhere(locationId) } : {}),
          },
          include: { items: true },
        });
    const returnsRevenueCOP = returns.reduce(
      (sum, row) => sum + (row.replacedCOP - row.returnedCOP),
      0,
    );
    // El costo sigue al ingreso: sale el de lo devuelto, entra el de lo que se
    // llevó a cambio. Si no, el margen del período saldría hundido.
    const returnsCostCOP = returns.reduce(
      (sum, row) =>
        sum +
        row.items.reduce(
          (acc, item) =>
            acc +
            item.unitCostCOP *
              item.quantity *
              (item.direction === 'IN' ? -1 : 1),
          0,
        ),
      0,
    );

    const revenueCOP = recognized.revenueCOP + returnsRevenueCOP;
    const costCOP = recognized.cogsCOP + returnsCostCOP;
    // Unidades y conteo de ventas se cuentan sobre las ventas CERRADAS en el
    // período, no sobre los abonos: una unidad no se vende por partes, y
    // repartir media unidad entre dos meses no le sirve a nadie.
    const unitsSold = recognized.closedUnits;
    // Por medio de pago: el del ABONO, no el de la venta. Es la pregunta de la
    // gaveta —cuánto entró en efectivo hoy— y una venta fiada que se cobró por
    // transferencia no puede seguir figurando como efectivo porque así se
    // registró en el mostrador.
    const byPaymentMethod = recognized.byMethod;

    // Desglose normal vs mayorista. Va con costo y margen propios, no solo con
    // ingresos: el punto de separarlos es poder ver que el mayorista factura
    // más y deja menos por unidad, y eso solo se ve comparando márgenes.
    const bySaleType = {
      RETAIL: this.emptyTypeBucket(),
      WHOLESALE: this.emptyTypeBucket(),
    };
    for (const type of ['RETAIL', 'WHOLESALE'] as const) {
      const bucket = bySaleType[type];
      const row = recognized.byType[type];
      bucket.salesCount = row.closedSales;
      bucket.revenueCOP = row.revenueCOP;
      bucket.costCOP = row.cogsCOP;
      bucket.shippingCOP = row.shippingCOP;
      bucket.unitsSold = row.closedUnits;
    }
    for (const bucket of Object.values(bySaleType)) {
      bucket.grossProfitCOP =
        bucket.revenueCOP - bucket.costCOP - bucket.shippingCOP;
      bucket.marginPct = this.marginPct(
        bucket.revenueCOP,
        bucket.costCOP + bucket.shippingCOP,
      );
      bucket.averageTicketCOP = bucket.salesCount
        ? Math.round(bucket.revenueCOP / bucket.salesCount)
        : 0;
    }

    return {
      /** Ventas que se CERRARON en el período (recibieron su último abono). */
      salesCount: recognized.closedSales,
      /** Plata que ENTRÓ en el período, venga de la venta de hoy o de un fiado. */
      revenueCOP,
      costCOP,
      /**
       * EL FLETE NO ES MARGEN.
       *
       * Está dentro de `revenueCOP` porque es plata que entró —el cliente paga
       * mercancía más envío en un solo giro— pero lo que se cobra por mandar el
       * paquete se va en pagar la guía, y esa guía es un gasto de finanzas que
       * nunca pasa por `costCOP` (ahí solo va el costo de la mercancía). Si no
       * se resta acá, cada envío se cuenta como utilidad pura: la tarjeta de
       * cada venta ya lo restaba y el total de arriba no, así que las dos
       * cifras de la misma pantalla no sumaban lo mismo.
       */
      shippingCOP: recognized.shippingCOP,
      grossProfitCOP: revenueCOP - costCOP - recognized.shippingCOP,
      marginPct: this.marginPct(revenueCOP, costCOP + recognized.shippingCOP),
      unitsSold,
      averageTicketCOP: recognized.closedSales
        ? Math.round(revenueCOP / recognized.closedSales)
        : 0,
      byPaymentMethod,
      bySaleType,
      pendingPayment,
      /**
       * De lo que entró, cuánto fue abono de una venta que sigue abierta. YA
       * ESTÁ DENTRO de `revenueCOP` —la plata entró— y viaja aparte para poder
       * decir "de los 800.000 de hoy, 200.000 son abonos de pedidos que todavía
       * no se cierran".
       */
      partialPaymentsCOP: recognized.openPaymentsCOP,
      /**
       * Lo que las devoluciones del período le quitaron (o sumaron) al ingreso.
       * Ya está aplicado en `revenueCOP`; viaja aparte para poder mostrarlo como
       * línea propia y que no parezca que se vendió menos.
       */
      returns: {
        count: returns.length,
        revenueImpactCOP: returnsRevenueCOP,
      },
    };
  }

  /**
   * LO COBRADO Y LO QUE SE DEBE, POR PRODUCTO.
   *
   * Responde "de la mantequilla, cuánto me ha entrado y cuánto me deben" sin
   * contar el resto de la venta. Cada abono se reparte entre las líneas con la
   * misma regla del estado de cuenta (lo asignado manda, el resto en
   * proporción; ver retail-payment-allocation.ts), y solo se suman las líneas
   * que coinciden con la búsqueda. Si una venta coincide por código o cliente y
   * ninguna línea menciona el término, cuenta la venta entera: ahí se buscó la
   * venta, no un producto.
   *
   * DOS BASES, LAS MISMAS DE LA PANTALLA:
   * - COBRADO es base caja: abonos cuyo `settledAt` cae en el rango. Es lo que
   *   se compara contra la caja.
   * - VENDIDO y POR COBRAR miran las ventas VENDIDAS en el rango, igual que
   *   `pendingPayment` del resumen.
   * Sin rango, todo el histórico. Todo es mercancía: el flete no es producto.
   */
  async getProductCollections(
    ctx: TenantContext,
    filters: {
      from?: string;
      to?: string;
      search?: string;
      productId?: string;
      saleType?: RetailSaleType;
      locationId?: string;
      paymentMethod?: RetailPaymentMethod;
    },
  ) {
    await this.tenantHelper.assertRetailTenant(ctx.tenantId);
    const term = normalizeTerm(filters.search);
    const ranged = Boolean(filters.from || filters.to);
    const sales = await this.prisma.retailSale.findMany({
      where: {
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        status: 'COMPLETED',
        ...(filters.saleType ? { saleType: filters.saleType } : {}),
        ...locationWhere(filters.locationId),
        AND: [
          this.searchWhere(filters.search),
          filters.productId
            ? { items: { some: { productId: filters.productId } } }
            : {},
          ranged
            ? {
                OR: [
                  this.soldAtRange(filters.from, filters.to),
                  {
                    payments: {
                      some: {
                        voidedAt: null,
                        ...this.settledAtRange(filters.from, filters.to),
                      },
                    },
                  },
                ],
              }
            : {},
        ],
      },
      select: {
        id: true,
        soldAt: true,
        totalCOP: true,
        discountCOP: true,
        shippingCOP: true,
        items: {
          select: {
            id: true,
            productId: true,
            name: true,
            variantLabel: true,
            sku: true,
            quantity: true,
            totalCOP: true,
            unitCostCOP: true,
          },
        },
        payments: {
          where: { voidedAt: null },
          orderBy: [{ paidAt: 'asc' }, { id: 'asc' }],
          select: {
            id: true,
            amountCOP: true,
            method: true,
            settledAt: true,
            voidedAt: true,
            allocations: { select: { saleItemId: true, amountCOP: true } },
          },
        },
      },
      take: 5000,
    });

    const fromDate = filters.from ? new Date(filters.from) : null;
    const toDate = filters.to ? new Date(filters.to) : null;
    const inRange = (date: Date | null) =>
      date !== null &&
      (!fromDate || date >= fromDate) &&
      (!toDate || date <= toDate);

    type Row = {
      key: string;
      productId: string | null;
      name: string;
      units: number;
      soldCOP: number;
      collectedCOP: number;
      costCOP: number;
      pendingCOP: number;
      byPaymentMethod: Partial<Record<RetailPaymentMethod, number>>;
    };
    const rows = new Map<string, Row>();
    const totals = {
      soldCOP: 0,
      units: 0,
      collectedCOP: 0,
      costCOP: 0,
      pendingCOP: 0,
      pendingSalesCount: 0,
      collectedSalesCount: 0,
      byPaymentMethod: {} as Partial<Record<RetailPaymentMethod, number>>,
    };

    for (const sale of sales) {
      const matching = sale.items.filter((item) => {
        if (filters.productId && item.productId !== filters.productId)
          return false;
        if (!term) return true;
        return normalizeTerm(
          `${item.name} ${item.variantLabel ?? ''} ${item.sku ?? ''}`,
        ).includes(term);
      });
      // Coincidió por código o cliente: la venta entera.
      const lines =
        matching.length || filters.productId ? matching : sale.items;
      if (!lines.length) continue;

      const split = splitSalePayments(toAllocationSale(sale));
      const soldInRange = !ranged || inRange(sale.soldAt);
      let salePending = 0;
      let saleCollected = 0;

      for (const item of lines) {
        const line = split.lines.get(item.id);
        if (!line) continue;
        const key = item.productId || item.name;
        const row =
          rows.get(key) ??
          ({
            key,
            productId: item.productId ?? null,
            name: item.name,
            units: 0,
            soldCOP: 0,
            collectedCOP: 0,
            costCOP: 0,
            pendingCOP: 0,
            byPaymentMethod: {},
          } as Row);
        rows.set(key, row);

        if (soldInRange) {
          row.units += item.quantity;
          row.soldCOP += line.netCOP;
          row.pendingCOP += line.balanceCOP;
          totals.units += item.quantity;
          totals.soldCOP += line.netCOP;
          totals.pendingCOP += line.balanceCOP;
          salePending += line.balanceCOP;
        }

        const lineCost = item.unitCostCOP * item.quantity;
        for (const payment of sale.payments) {
          if (!inRange(payment.settledAt) && ranged) continue;
          if (!ranged && !payment.settledAt) continue;
          const amount = split.byPayment.get(payment.id)?.get(item.id) ?? 0;
          if (amount <= 0) continue;
          row.byPaymentMethod[payment.method] =
            (row.byPaymentMethod[payment.method] ?? 0) + amount;
          totals.byPaymentMethod[payment.method] =
            (totals.byPaymentMethod[payment.method] ?? 0) + amount;
          if (
            filters.paymentMethod &&
            payment.method !== filters.paymentMethod
          ) {
            continue;
          }
          const cost =
            line.netCOP > 0 ? Math.round((lineCost * amount) / line.netCOP) : 0;
          row.collectedCOP += amount;
          row.costCOP += cost;
          totals.collectedCOP += amount;
          totals.costCOP += cost;
          saleCollected += amount;
        }
      }
      if (salePending > 0) totals.pendingSalesCount += 1;
      if (saleCollected > 0) totals.collectedSalesCount += 1;
    }

    return {
      ...totals,
      profitCOP: totals.collectedCOP - totals.costCOP,
      rows: [...rows.values()]
        .filter((row) => row.soldCOP || row.collectedCOP || row.pendingCOP)
        .map((row) => ({ ...row, profitCOP: row.collectedCOP - row.costCOP }))
        .sort(
          (a, b) => b.collectedCOP - a.collectedCOP || b.soldCOP - a.soldCOP,
        ),
    };
  }

  private emptyTypeBucket() {
    return {
      salesCount: 0,
      revenueCOP: 0,
      costCOP: 0,
      /** Flete reconocido en este tipo de venta. Va dentro de `revenueCOP`. */
      shippingCOP: 0,
      grossProfitCOP: 0,
      marginPct: 0,
      unitsSold: 0,
      averageTicketCOP: 0,
    };
  }

  private marginPct(revenueCOP: number, costCOP: number): number {
    if (revenueCOP <= 0) return 0;
    return Math.round(((revenueCOP - costCOP) / revenueCOP) * 1000) / 10;
  }

  /**
   * Cobra una venta de mostrador. Todo ocurre en una transacción:
   * valida stock → descuenta → deja kardex → congela costo → numera la venta.
   * Si algo falla, no queda ni stock movido ni venta a medias.
   */
  /**
   * @param origin Solo lo pasa el agente. No va en el DTO a propósito: por HTTP
   * nadie puede declarar que una venta entró por otro canal.
   */
  async createSale(
    ctx: TenantContext,
    dto: CreateRetailSaleDto,
    origin?: CaptureOrigin,
  ) {
    await this.tenantHelper.assertRetailTenant(ctx.tenantId);
    if (dto.customerId) {
      await this.tenantHelper.assertScopedRecord(
        'retailCustomer',
        ctx,
        dto.customerId,
        'Customer',
      );
    }

    const productIds = [...new Set(dto.items.map((item) => item.productId))];

    const sale = await this.prisma.$transaction(async (tx) => {
      const products = await tx.retailProduct.findMany({
        where: {
          id: { in: productIds },
          tenantId: ctx.tenantId,
          branchId: ctx.branchId,
          deletedAt: null,
        },
      });
      if (products.length !== productIds.length) {
        throw new BadRequestException(
          'Hay productos que no existen en esta tienda',
        );
      }
      const byId = new Map(products.map((product) => [product.id, product]));

      const variants = await tx.retailProductVariant.findMany({
        where: { productId: { in: productIds } },
      });
      const variantById = new Map(
        variants.map((variant) => [variant.id, variant]),
      );

      // Una venta con entrega pendiente NO mueve inventario al cobrarse: la
      // mercancía sigue en la estantería hasta que se entregue, y de hecho
      // puede que ni haya llegado todavía. Por eso tampoco se valida stock ni
      // se exige el aroma: el cliente compró "11 unidades", y de cuáles son se
      // decide en cada entrega (ver `addDelivery`).
      const isPending = dto.deliveryStatus === 'PENDING';

      // Un producto que reparte no se puede vender "en general": habría que
      // adivinar de qué aroma descontar, y el reparto quedaría descuadrado
      // contra el total sin forma de saber quién se movió.
      for (const item of dto.items) {
        const product = byId.get(item.productId)!;
        if (isPending || !product.stockOptionId || !product.trackStock)
          continue;
        if (!item.variantId) {
          throw new BadRequestException(
            `"${product.name}" reparte existencias por opción: indica cuál se vende`,
          );
        }
        const variant = variantById.get(item.variantId);
        if (!variant || variant.productId !== product.id) {
          throw new BadRequestException(
            `La opción elegida no pertenece a "${product.name}"`,
          );
        }
      }

      // Se agrupa por producto y valor: dos líneas del mismo ítem deben validar
      // el stock sumado, y dos aromas distintos validan contra filas distintas.
      const requestedQty = new Map<string, number>();
      for (const item of dto.items) {
        const key = stockKey(item.productId, item.variantId ?? null);
        requestedQty.set(key, (requestedQty.get(key) ?? 0) + item.quantity);
      }

      // Bodega elegida en el mostrador, por grupo. Dos líneas del mismo producto
      // y aroma comparten fila de inventario, así que la última elección manda:
      // no se puede sacar el mismo aroma de dos sitios en una sola venta.
      const preferredLocationByKey = new Map<string, string | null>();
      for (const item of dto.items) {
        if (!item.locationId) continue;
        preferredLocationByKey.set(
          stockKey(item.productId, item.variantId ?? null),
          item.locationId,
        );
      }

      // Fechas que el vendedor dijo que tomó, por grupo, y las anotadas en
      // unidades "sin fecha". Ver `SaleLotPickDto`.
      const lotPicksByKey = new Map<string, LotPick[]>();
      const notedByKey = new Map<
        string,
        Array<{ qty: number; expiresOn: string }>
      >();
      for (const item of dto.items) {
        if (!item.lotPicks?.length) continue;
        const key = stockKey(item.productId, item.variantId ?? null);
        for (const pick of item.lotPicks) {
          lotPicksByKey.set(key, [
            ...(lotPicksByKey.get(key) ?? []),
            { lotId: pick.lotId ?? null, qty: pick.qty },
          ]);
          if (!pick.lotId && pick.expiresOn) {
            notedByKey.set(key, [
              ...(notedByKey.get(key) ?? []),
              { qty: pick.qty, expiresOn: pick.expiresOn },
            ]);
          }
        }
      }

      const productQty = new Map<string, number>();
      for (const [key, quantity] of requestedQty) {
        const { productId } = splitStockKey(key);
        productQty.set(productId, (productQty.get(productId) ?? 0) + quantity);
      }

      for (const [productId, quantity] of productQty) {
        const product = byId.get(productId)!;
        if (!product.isActive) {
          throw new BadRequestException(`"${product.name}" no está disponible`);
        }
        if (!isPending && product.trackStock && product.stock < quantity) {
          throw new BadRequestException(
            `Stock insuficiente de "${product.name}": hay ${product.stock}, se piden ${quantity}`,
          );
        }
      }

      for (const [key, quantity] of requestedQty) {
        const { productId, variantId } = splitStockKey(key);
        if (isPending || !variantId || !byId.get(productId)!.trackStock)
          continue;
        const variant = variantById.get(variantId)!;
        if (variant.stock < quantity) {
          const product = byId.get(productId)!;
          throw new BadRequestException(
            `Stock insuficiente de "${product.name} · ${variant.label}": hay ${variant.stock}, se piden ${quantity}`,
          );
        }
      }

      const items = dto.items.map((item) => {
        const product = byId.get(item.productId)!;
        const unitPriceCOP = item.unitPriceCOP ?? product.priceCOP;
        const discountCOP = item.discountCOP ?? 0;
        const totalCOP = unitPriceCOP * item.quantity - discountCOP;
        if (totalCOP < 0) {
          throw new BadRequestException(
            `El descuento de "${product.name}" supera el valor de la línea`,
          );
        }
        const variant = item.variantId
          ? variantById.get(item.variantId)
          : undefined;
        return {
          productId: product.id,
          // En una venta pendiente nada salió todavía; en una normal, todo.
          deliveredQty: isPending ? 0 : item.quantity,
          variantId: variant?.id ?? null,
          // Congelada en la línea: el recibo tiene que seguir diciendo "Arrurú"
          // aunque después se borre o renombre el aroma.
          variantLabel: variant?.label ?? null,
          name: product.name,
          sku: product.sku,
          quantity: item.quantity,
          unitPriceCOP,
          // COSTO PROMEDIO y no el de reposición: la utilidad mide lo que
          // costó LO QUE SALIÓ. Con `costCOP` (lo que cuesta traer otra), las
          // unidades que entraron más baratas —o gratis por error del
          // proveedor— se vendían costeadas de más y la ganancia salía
          // subestimada. Ver `shared/retail-costing.ts`.
          unitCostCOP: costingCostCOP(product),
          discountCOP,
          totalCOP,
        };
      });

      const subtotalCOP = items.reduce((sum, item) => sum + item.totalCOP, 0);
      const saleDiscountCOP = dto.discountCOP ?? 0;
      const totalCOP = subtotalCOP - saleDiscountCOP;
      if (totalCOP < 0) {
        throw new BadRequestException(
          'El descuento supera el total de la venta',
        );
      }
      const costCOP = items.reduce(
        (sum, item) => sum + item.unitCostCOP * item.quantity,
        0,
      );

      if (dto.receivedCOP !== undefined && dto.receivedCOP < totalCOP) {
        throw new BadRequestException(
          `El efectivo recibido (${dto.receivedCOP}) es menor al total (${totalCOP})`,
        );
      }

      // ABONO DE MOSTRADOR. El cliente deja una parte y se lleva la mercancía
      // fiada, o la separa hasta terminar de pagarla. Nace aquí y no en una
      // segunda llamada porque es el mismo acto: obligar a crear la venta y
      // después abonarla es el doble de trabajo para el vendedor, y entre las
      // dos llamadas la venta figura debiendo plata que ya está en la caja.
      const depositCOP = dto.depositCOP ?? 0;
      const depositMethod = dto.depositMethod ?? dto.paymentMethod ?? 'CASH';
      if (depositCOP > 0) {
        if ((dto.paymentStatus ?? 'PAID') !== 'PENDING') {
          throw new BadRequestException(
            "Un abono solo aplica a una venta que queda debiendo: manda paymentStatus 'PENDING'",
          );
        }
        if (depositCOP >= totalCOP) {
          throw new BadRequestException(
            `El abono (${depositCOP}) cubre el total (${totalCOP}): registra la venta como cobrada`,
          );
        }
        // Un abono financiado exige congelar la comisión sobre ESE monto y
        // dejar el giro pendiente. Se registra con el endpoint de abonos, que
        // es el que sabe hacerlo.
        if (depositMethod === 'FINANCING') {
          throw new BadRequestException(
            'Un abono con financiación se registra aparte, sobre la venta ya creada',
          );
        }
      }

      // La venta de ayer digitada hoy lleva la fecha de ayer: es el día en que
      // pasó, y finanzas cuenta por `soldAt`. Los sellos de cobro y entrega van
      // con ella —si se vendió y se entregó ayer, no se entregó hoy—.
      const soldAt = this.resolveSoldAt(dto.soldAt);

      // FINANCIACIÓN: se congelan los términos que regían el día de la venta.
      //
      // La venta queda cobrada —al cliente no se le persigue, el riesgo es del
      // financiador— pero la plata NO entra hoy: el abono nace con `settledAt`
      // en NULL y solo pesa cuando se registre el giro.
      const financing =
        dto.paymentMethod === 'FINANCING'
          ? await this.resolveFinancing(tx, ctx, {
              providerId: dto.financingProviderId,
              amountCOP: totalCOP,
              at: soldAt,
              paymentStatus: dto.paymentStatus,
              authCode: dto.financingAuthCode,
            })
          : null;

      const created = await tx.retailSale.create({
        data: {
          tenantId: ctx.tenantId,
          branchId: ctx.branchId,
          code: await this.nextSaleCode(tx, ctx.tenantId),
          soldAt,
          customerId: dto.customerId,
          userId: ctx.userId,
          cashSessionId: dto.cashSessionId,
          subtotalCOP,
          discountCOP: saleDiscountCOP,
          totalCOP,
          costCOP,
          paymentMethod: dto.paymentMethod ?? 'CASH',
          ...(financing
            ? {
                financingProviderId: financing.terms.financingProviderId,
                financingProviderName: financing.terms.financingProviderName,
                financingFeeBps: financing.terms.financingFeeBps,
                financingFeeCOP: financing.terms.financingFeeCOP,
                financingAuthCode: dto.financingAuthCode,
                financingStatus: dto.financingStatus ?? 'APPROVED',
              }
            : {}),
          saleType: dto.saleType ?? 'RETAIL',
          deliveryStatus: dto.deliveryStatus ?? 'DELIVERED',
          paymentStatus: dto.paymentStatus ?? 'PAID',
          // Se sella ya si sale pagada: el histórico no tiene que adivinar
          // cuándo entró plata que entró en el acto.
          paidAt: dto.paymentStatus === 'PENDING' ? null : soldAt,
          // Se sella la fecha ya si sale entregada: así el histórico no tiene
          // que adivinar cuándo se entregó lo que nunca estuvo pendiente.
          deliveredAt: dto.deliveryStatus === 'PENDING' ? null : soldAt,
          deliveryNote: dto.deliveryNote,
          capturedVia: origin?.channel,
          agentProposalId: origin?.proposalId,
          receivedCOP: dto.receivedCOP,
          changeCOP:
            dto.receivedCOP !== undefined ? dto.receivedCOP - totalCOP : null,
          note: dto.note,
          items: { create: items },
        },
        include: {
          ...SALE_INCLUDE,
        },
      });

      // Solo la venta entregada en el acto mueve inventario aquí. La pendiente
      // lo mueve entrega por entrega.
      if (!isPending) {
        const takesByKey = new Map<string, LotTake[]>();
        const locationByKey = await this.applyStockDelta(
          tx,
          ctx,
          created.id,
          requestedQty,
          byId,
          -1,
          undefined,
          preferredLocationByKey,
          undefined,
          { picksByKey: lotPicksByKey, takesOut: takesByKey },
        );

        // De qué fecha salió cada línea. Solo en productos que vencen: en los
        // demás no hay nada que contar y la columna queda NULL.
        const allocationsByItem = new Map<string, Prisma.InputJsonValue>();
        for (const [key, quantity] of requestedQty) {
          const { productId } = splitStockKey(key);
          if (!byId.get(productId)?.tracksExpiry) continue;
          const lines = created.items.filter(
            (item) => stockKey(item.productId, item.variantId ?? null) === key,
          );
          const perLine = splitAllocations(
            buildAllocations(
              takesByKey.get(key) ?? [],
              quantity,
              notedByKey.get(key),
            ),
            lines.map((line) => line.quantity),
          );
          lines.forEach((line, index) =>
            allocationsByItem.set(line.id, perLine[index]),
          );
        }

        // La línea guarda de qué bodega salió. Se estampa DESPUÉS y no al
        // crearla porque hasta que no se reparte el stock no se sabe: cuando en
        // la principal no alcanza, la bodega la decide el reparto, no el cajero.
        for (const item of created.items) {
          const locationId = locationByKey.get(
            stockKey(item.productId, item.variantId ?? null),
          );
          const lotAllocations = allocationsByItem.get(item.id);
          if (!locationId && !lotAllocations) continue;
          await tx.retailSaleItem.update({
            where: { id: item.id },
            data: {
              ...(locationId ? { locationId } : {}),
              ...(lotAllocations ? { lotAllocations } : {}),
            },
          });
        }
      }

      if (dto.customerId) {
        await tx.retailCustomer.update({
          where: { id: dto.customerId },
          data: {
            totalSpentCOP: { increment: totalCOP },
            salesCount: { increment: 1 },
            lastPurchaseAt: created.soldAt,
          },
        });
      }

      // La venta cobrada en el acto nace con su abono. No es burocracia: si el
      // cobro de mostrador no dejara fila, esa venta figuraría con 0 abonado y
      // el saldo diría que el cliente debe todo. Todo lo que entra, entra por
      // acá — una sola forma de contestar "¿cuánto ya pagó?".
      const paidInFull = (dto.paymentStatus ?? 'PAID') !== 'PENDING';
      if (paidInFull && totalCOP > 0) {
        await tx.retailSalePayment.create({
          data: {
            tenantId: ctx.tenantId,
            branchId: ctx.branchId,
            saleId: created.id,
            amountCOP: totalCOP,
            method: dto.paymentMethod ?? 'CASH',
            paidAt: soldAt,
            // Cuándo entró la plata de verdad. En efectivo, tarjeta y
            // transferencia es el mismo instante. En financiación NO: ese día
            // queda abierto hasta que el financiador gire.
            settledAt: financing ? null : soldAt,
            ...(financing ? financing.terms : {}),
            ...(financing ? { financingAuthCode: dto.financingAuthCode } : {}),
            userId: ctx.userId,
            userName: ctx.name,
            cashSessionId: dto.cashSessionId,
          },
        });
        await this.syncSalePayment(tx, created.id);
      }

      // El abono del separado o del fiado entra por la misma puerta que
      // cualquier otro: fila en el ledger y `paymentStatus` derivado, que lo
      // deja en PARTIAL. Nada de escribir el estado a mano.
      if (!paidInFull && depositCOP > 0) {
        await tx.retailSalePayment.create({
          data: {
            tenantId: ctx.tenantId,
            branchId: ctx.branchId,
            saleId: created.id,
            amountCOP: depositCOP,
            method: depositMethod,
            paidAt: soldAt,
            settledAt: soldAt,
            userId: ctx.userId,
            userName: ctx.name,
            cashSessionId: dto.cashSessionId,
          },
        });
        await this.syncSalePayment(tx, created.id);
      }

      const summary = financing
        ? `Venta registrada por ${formatCOP(totalCOP)}, financiada con ${financing.terms.financingProviderName} · comisión ${formatFeePct(financing.terms.financingFeeBps)} (${formatCOP(financing.terms.financingFeeCOP)}) · quedan ${formatCOP(totalCOP - financing.terms.financingFeeCOP)} por desembolsar`
        : paidInFull
          ? `Venta registrada por ${formatCOP(totalCOP)}, cobrada (${PAYMENT_METHOD_LABEL[dto.paymentMethod ?? 'CASH']})`
          : depositCOP > 0
            ? `Venta registrada por ${formatCOP(totalCOP)} · abonó ${formatCOP(depositCOP)} (${PAYMENT_METHOD_LABEL[depositMethod]}) · quedan ${formatCOP(totalCOP - depositCOP)}`
            : `Venta registrada por ${formatCOP(totalCOP)}, sin cobrar`;
      await this.logSaleEvent(tx, ctx, created.id, {
        kind: 'CREATED',
        summary: origin
          ? `${summary} · entró por ${CAPTURE_CHANNEL_LABEL[origin.channel]}`
          : summary,
        note: dto.note,
        detail: {
          ...(origin
            ? {
                capturedVia: origin.channel,
                agentProposalId: origin.proposalId,
              }
            : {}),
          totalCOP,
          discountCOP: saleDiscountCOP,
          units: items.reduce((sum, item) => sum + item.quantity, 0),
          paid: paidInFull,
          ...(depositCOP > 0
            ? { depositCOP, depositMethod, balanceCOP: totalCOP - depositCOP }
            : {}),
        },
        occurredAt: soldAt,
      });

      return created;
    }, this.txOptions);

    const result = await this.getSale(ctx, sale.id);
    this.notifySaleCreated(ctx, result);
    return result;
  }

  /**
   * Push al dueño y a los administradores cuando alguien del equipo registra
   * una venta. Quien la hizo no se avisa a sí mismo. Tocarla abre la venta en
   * el histórico (`?sale=RS-…`). Best-effort: nunca tumba la venta.
   */
  private notifySaleCreated(
    ctx: TenantContext,
    sale: {
      id: string;
      code: string;
      totalCOP: number;
      customerName: string | null;
      paymentStatus: string;
    },
  ) {
    const pending = sale.paymentStatus !== 'PAID';
    void this.notifications
      .dispatch({
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        vertical: 'retail',
        type: 'retail.sale.created',
        title: `Nueva venta ${sale.code} · ${formatCOP(sale.totalCOP)}`,
        body: [
          ctx.name ? `Registrada por ${ctx.name}` : null,
          sale.customerName,
          pending ? 'Pendiente de pago' : null,
        ]
          .filter(Boolean)
          .join(' · '),
        url: `/retail/finance/sales?sale=${encodeURIComponent(sale.code)}`,
        payload: { saleId: sale.id },
        excludeUserId: ctx.userId,
      })
      .catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.warn(`Sale notification dispatch failed: ${message}`);
      });
  }

  /**
   * Registra una entrega parcial y mueve el inventario.
   *
   * Es AQUÍ donde sale la mercancía de una venta pendiente, no al cobrar: hasta
   * este momento las unidades seguían en la estantería. Cada llamada puede
   * entregar parte de una línea (1 de 11 hoy, 5 la semana que viene) y con el
   * aroma que efectivamente salió, que es un dato que al cobrar no existía.
   *
   * La venta pasa a DELIVERED sola, cuando ya no queda nada por entregar.
   */
  async addDelivery(ctx: TenantContext, id: string, dto: DeliverRetailSaleDto) {
    await this.tenantHelper.assertScopedRecord('retailSale', ctx, id, 'Sale');

    const sale = await this.prisma.$transaction(
      (tx) => this.deliverInTransaction(tx, ctx, id, dto),
      this.txOptions,
    );

    return this.toSaleDto(sale);
  }

  /**
   * El cuerpo de la entrega, sin abrir transacción propia.
   *
   * Público porque el despacho de un envío entrega varias ventas de una sola
   * vez y tiene que hacerlo TODO dentro de la misma transacción: si la segunda
   * venta falla por falta de stock, la primera no puede quedar entregada y con
   * el inventario ya descontado. `addDelivery` es el mismo trabajo con su
   * transacción alrededor, para la entrega de una venta suelta.
   *
   * Quien llame por acá ya debe haber validado el alcance del tenant.
   */
  async deliverInTransaction(
    tx: Prisma.TransactionClient,
    ctx: TenantContext,
    id: string,
    dto: DeliverRetailSaleDto,
    /** Paquete en el que sale, cuando la entrega viene de despachar un envío. */
    shipmentId?: string,
  ) {
    const existing = await tx.retailSale.findUniqueOrThrow({
      where: { id },
      include: { items: true },
    });
    if (existing.status === 'VOIDED') {
      throw new BadRequestException(
        'La venta está anulada: no hay nada que entregar',
      );
    }
    if (existing.deliveryStatus === 'DELIVERED') {
      throw new BadRequestException('Esta venta ya figura como entregada');
    }

    const itemById = new Map(existing.items.map((item) => [item.id, item]));
    const productIds = [
      ...new Set(existing.items.map((item) => item.productId)),
    ];
    const products = await tx.retailProduct.findMany({
      where: { id: { in: productIds } },
    });
    const productById = new Map(products.map((p) => [p.id, p]));
    const variants = await tx.retailProductVariant.findMany({
      where: { productId: { in: productIds } },
    });
    const variantById = new Map(variants.map((v) => [v.id, v]));

    // Se valida TODO antes de mover nada: una entrega a medias dejaría stock
    // descontado sin que la línea quede marcada, y eso no se puede deshacer
    // desde la interfaz.
    //
    // SE VALIDA SOBRE LOS TOTALES, no línea por línea. Una misma línea de venta
    // llega repartida en varias líneas de entrega —10 mantequillas salen como 3
    // Arrurú, 4 Sandía y 3 Melón—, y comprobando cada una por separado tres
    // renglones de 10 pasaban el filtro y descontaban 30. Hay que sumar primero
    // y comparar después, en los tres frentes: lo que falta de la venta, el
    // stock del producto y el de cada valor.
    const byItem = new Map<string, number>();
    const byProduct = new Map<string, number>();
    const byVariant = new Map<string, number>();

    for (const line of dto.items) {
      const item = itemById.get(line.saleItemId);
      if (!item) {
        throw new BadRequestException(
          'Una de las líneas no pertenece a esta venta',
        );
      }
      if (line.quantity <= 0) {
        throw new BadRequestException(
          'La cantidad a entregar debe ser mayor a 0',
        );
      }
      byItem.set(
        line.saleItemId,
        (byItem.get(line.saleItemId) ?? 0) + line.quantity,
      );

      const product = productById.get(item.productId)!;
      if (!product.trackStock) continue;
      byProduct.set(
        product.id,
        (byProduct.get(product.id) ?? 0) + line.quantity,
      );

      if (product.stockOptionId) {
        if (!line.variantId) {
          throw new BadRequestException(
            `"${product.name}" reparte existencias por opción: indica cuál estás entregando`,
          );
        }
        const variant = variantById.get(line.variantId);
        if (!variant || variant.productId !== product.id) {
          throw new BadRequestException(
            `La opción elegida no pertenece a "${product.name}"`,
          );
        }
        byVariant.set(
          line.variantId,
          (byVariant.get(line.variantId) ?? 0) + line.quantity,
        );
      }
    }

    for (const [saleItemId, quantity] of byItem) {
      const item = itemById.get(saleItemId)!;
      const remaining = item.quantity - item.deliveredQty;
      if (quantity > remaining) {
        throw new BadRequestException(
          `De "${item.name}" quedan ${remaining} por entregar, no ${quantity}`,
        );
      }
    }

    for (const [productId, quantity] of byProduct) {
      const product = productById.get(productId)!;
      if (product.stock < quantity) {
        throw new BadRequestException(
          `No hay suficiente "${product.name}": hay ${product.stock}, se entregan ${quantity}`,
        );
      }
    }

    for (const [variantId, quantity] of byVariant) {
      const variant = variantById.get(variantId)!;
      const product = productById.get(variant.productId)!;
      if (variant.stock < quantity) {
        throw new BadRequestException(
          `No hay suficiente "${product.name} · ${variant.label}": hay ${variant.stock}, se entregan ${quantity}`,
        );
      }
    }

    for (const line of dto.items) {
      const item = itemById.get(line.saleItemId)!;
      const product = productById.get(item.productId)!;

      const delivery = await tx.retailSaleDelivery.create({
        data: {
          tenantId: ctx.tenantId,
          branchId: ctx.branchId,
          saleId: id,
          saleItemId: item.id,
          variantId: line.variantId ?? null,
          quantity: line.quantity,
          note: dto.note,
          userId: ctx.userId,
          shipmentId: shipmentId ?? null,
        },
      });

      await tx.retailSaleItem.update({
        where: { id: item.id },
        data: { deliveredQty: { increment: line.quantity } },
      });

      if (!product.trackStock) continue;

      const stockAfter = product.stock - line.quantity;
      await tx.retailProduct.update({
        where: { id: product.id },
        data: { stock: stockAfter },
      });
      // Se refresca en memoria porque dos líneas pueden ser del mismo
      // producto y el `stockAfter` del kardex tiene que ir encadenado.
      product.stock = stockAfter;

      if (line.variantId) {
        await tx.retailProductVariant.update({
          where: { id: line.variantId },
          data: { stock: { decrement: line.quantity } },
        });
      }

      // La bodega que la línea ya traía manda —se eligió al vender—; si no
      // traía, sale de donde haya empezando por la principal.
      const { primaryLocationId, lotTakes } = await allocateOut(tx, ctx, {
        productId: product.id,
        variantId: line.variantId ?? null,
        quantity: line.quantity,
        preferredLocationId: item.locationId,
        // Las fechas que se entregan. Sin elegir, sale lo que vence antes.
        lots: line.lotPicks?.length
          ? {
              kind: 'pick',
              picks: line.lotPicks.map((pick) => ({
                lotId: pick.lotId ?? null,
                qty: pick.qty,
              })),
            }
          : undefined,
      });

      // De qué fecha salió esta entrega, para que anularla la devuelva a su
      // lote. Solo en productos que vencen.
      if (product.tracksExpiry) {
        await tx.retailSaleDelivery.update({
          where: { id: delivery.id },
          data: {
            lotAllocations: buildAllocations(
              lotTakes,
              line.quantity,
              (line.lotPicks ?? [])
                .filter((pick) => !pick.lotId && pick.expiresOn)
                .map((pick) => ({ qty: pick.qty, expiresOn: pick.expiresOn! })),
            ),
          },
        });
      }

      // Una venta pendiente se despacha cuando llega la mercancía, que puede ser
      // días después: hasta ahora la línea no tenía bodega, y esta entrega es la
      // primera vez que se sabe de dónde salió.
      if (!item.locationId && primaryLocationId) {
        await tx.retailSaleItem.update({
          where: { id: item.id },
          data: { locationId: primaryLocationId },
        });
      }

      await tx.retailStockMovement.create({
        data: {
          tenantId: ctx.tenantId,
          branchId: ctx.branchId,
          productId: product.id,
          variantId: line.variantId ?? null,
          type: 'SALE',
          quantity: -line.quantity,
          stockAfter,
          locationId: primaryLocationId,
          unitCostCOP: item.unitCostCOP,
          reason: 'Entrega de venta pendiente',
          reference: id,
          userId: ctx.userId,
        },
      });
    }

    // ¿Quedó algo pendiente? Se relee en vez de calcularlo a mano para no
    // depender de que el mapa en memoria siga al día.
    const remainingItems = await tx.retailSaleItem.findMany({
      where: { saleId: id },
      select: { quantity: true, deliveredQty: true },
    });
    const fullyDelivered = remainingItems.every(
      (item) => item.deliveredQty >= item.quantity,
    );

    const deliveredUnits = [...byItem.values()].reduce(
      (sum, quantity) => sum + quantity,
      0,
    );
    const pendingUnits = remainingItems.reduce(
      (sum, item) => sum + Math.max(0, item.quantity - item.deliveredQty),
      0,
    );
    await this.logSaleEvent(tx, ctx, id, {
      kind: 'DELIVERY',
      summary: fullyDelivered
        ? `Entrega de ${deliveredUnits} unidad(es): queda entregada completa`
        : `Entrega de ${deliveredUnits} unidad(es): faltan ${pendingUnits}`,
      note: dto.note,
      detail: {
        deliveredUnits,
        pendingUnits,
        ...(shipmentId ? { shipmentId } : {}),
      },
    });

    return tx.retailSale.update({
      where: { id },
      data: {
        ...(fullyDelivered
          ? { deliveryStatus: 'DELIVERED' as const, deliveredAt: new Date() }
          : {}),
        // La nota se acumula: lo que se anotó al vender sigue siendo el
        // contexto de la entrega, así que no se pisa.
        deliveryNote: dto.note
          ? [existing.deliveryNote, dto.note].filter(Boolean).join(' · ')
          : existing.deliveryNote,
      },
      include: {
        ...SALE_INCLUDE,
      },
    });
  }

  /**
   * Registra un abono: plata que entró por esta venta.
   *
   * EL CASO. El cliente manda 50.000 de un pedido de 300.000 y el resto
   * después. Antes esto no se podía anotar —la venta estaba cobrada o no— y lo
   * que se hacía era bajarle el precio a mano, dejando el histórico diciendo que
   * se vendió más barato en vez de que el cliente ya había abonado.
   *
   * NO PUEDE PASARSE DEL SALDO. Cobrar de más no es un abono, es otra cosa (una
   * propina, un anticipo del siguiente pedido) y meterla aquí dejaría la venta
   * diciendo que se pagó más de lo que valía.
   *
   * NO MUEVE FINANZAS. El ingreso se cuenta por la venta entera en su día, como
   * siempre; el abono responde cuánto de esa venta ya entró.
   */
  async addPayment(
    ctx: TenantContext,
    id: string,
    dto: CreateRetailSalePaymentDto,
  ) {
    await this.tenantHelper.assertScopedRecord('retailSale', ctx, id, 'Sale');

    const existing = await this.prisma.retailSale.findUniqueOrThrow({
      where: { id },
      select: {
        status: true,
        totalCOP: true,
        paidCOP: true,
        paymentMethod: true,
      },
    });
    if (existing.status === 'VOIDED') {
      throw new BadRequestException(
        'La venta está anulada: no hay nada que abonar',
      );
    }

    const balanceCOP = existing.totalCOP - existing.paidCOP;
    if (balanceCOP <= 0) {
      throw new BadRequestException('Esta venta ya está cobrada completa');
    }
    if (dto.amountCOP > balanceCOP) {
      throw new BadRequestException(
        `El abono (${dto.amountCOP}) es mayor que el saldo (${balanceCOP})`,
      );
    }

    const method = dto.paymentMethod ?? existing.paymentMethod;
    const paidAt = this.resolveSoldAt(dto.paidAt);

    await this.prisma.$transaction(async (tx) => {
      const allocations = await this.checkAllocations(
        tx,
        id,
        dto.amountCOP,
        dto.allocations,
      );
      // La comisión se congela sobre EL ABONO, no sobre el total de la venta:
      // si el cliente financia 800.000 de una venta de 1.200.000, el
      // financiador solo cobra comisión por lo que prestó.
      const financing =
        method === 'FINANCING'
          ? await this.resolveFinancing(tx, ctx, {
              providerId: dto.financingProviderId,
              amountCOP: dto.amountCOP,
              at: paidAt,
              authCode: dto.financingAuthCode,
            })
          : null;

      await tx.retailSalePayment.create({
        data: {
          tenantId: ctx.tenantId,
          branchId: ctx.branchId,
          saleId: id,
          amountCOP: dto.amountCOP,
          method,
          paidAt,
          settledAt: financing ? null : paidAt,
          ...(financing ? financing.terms : {}),
          ...(financing ? { financingAuthCode: dto.financingAuthCode } : {}),
          note: dto.note,
          userId: ctx.userId,
          userName: ctx.name,
          cashSessionId: dto.cashSessionId,
          ...(allocations.length
            ? {
                allocations: {
                  create: allocations.map((row) => ({
                    tenantId: ctx.tenantId,
                    saleItemId: row.saleItemId,
                    amountCOP: row.amountCOP,
                  })),
                },
              }
            : {}),
        },
      });

      if (financing) {
        await tx.retailSale.update({
          where: { id },
          data: {
            financingProviderId: financing.terms.financingProviderId,
            financingProviderName: financing.terms.financingProviderName,
            financingAuthCode: dto.financingAuthCode,
            financingStatus: 'APPROVED',
          },
        });
      }

      const { paidCOP, totalCOP } = await this.syncSalePayment(tx, id);
      const complete = paidCOP >= totalCOP;

      await this.logSaleEvent(tx, ctx, id, {
        kind: 'PAYMENT',
        summary: financing
          ? `Cobro de ${formatCOP(dto.amountCOP)} con ${financing.terms.financingProviderName} · comisión ${formatFeePct(financing.terms.financingFeeBps)} (${formatCOP(financing.terms.financingFeeCOP)}) · pendiente de desembolso`
          : complete
            ? `Cobro completo de ${formatCOP(dto.amountCOP)} (${PAYMENT_METHOD_LABEL[method]})`
            : `Abono de ${formatCOP(dto.amountCOP)} (${PAYMENT_METHOD_LABEL[method]}) · quedan ${formatCOP(totalCOP - paidCOP)}`,
        note:
          [allocationSummary(allocations), dto.note]
            .filter(Boolean)
            .join(' · ') || undefined,
        detail: {
          amountCOP: dto.amountCOP,
          method,
          paidCOP,
          balanceCOP: totalCOP - paidCOP,
          ...(allocations.length
            ? { allocations: allocationDetail(allocations) }
            : {}),
        },
        occurredAt: paidAt,
      });
    }, this.txOptions);

    return this.getSale(ctx, id);
  }

  /**
   * Dice a qué productos fue un abono YA registrado.
   *
   * EL CASO. Se abonaron 20.000 y la nota dice "kit + mantequilla mini", pero
   * nadie lo marcó al registrar. No mueve plata ni fechas: solo cambia cómo se
   * reparte ese abono entre las líneas. Vacío lo devuelve a la proporción.
   */
  async setPaymentAllocations(
    ctx: TenantContext,
    id: string,
    paymentId: string,
    dto: SetPaymentAllocationsDto,
  ) {
    await this.tenantHelper.assertScopedRecord('retailSale', ctx, id, 'Sale');
    const payment = await this.prisma.retailSalePayment.findFirst({
      where: { id: paymentId, saleId: id, tenantId: ctx.tenantId },
      select: { id: true, amountCOP: true, voidedAt: true, paidAt: true },
    });
    if (!payment)
      throw new BadRequestException('Ese abono no es de esta venta');
    if (payment.voidedAt) {
      throw new BadRequestException('Ese abono está anulado: no pagó nada');
    }

    await this.prisma.$transaction(async (tx) => {
      const allocations = await this.checkAllocations(
        tx,
        id,
        payment.amountCOP,
        dto.allocations,
        undefined,
        paymentId,
      );
      await tx.retailSalePaymentAllocation.deleteMany({ where: { paymentId } });
      if (allocations.length) {
        await tx.retailSalePaymentAllocation.createMany({
          data: allocations.map((row) => ({
            tenantId: ctx.tenantId,
            paymentId,
            saleItemId: row.saleItemId,
            amountCOP: row.amountCOP,
          })),
        });
      }
      await this.logSaleEvent(tx, ctx, id, {
        kind: 'NOTE',
        summary: allocations.length
          ? `El abono de ${formatCOP(payment.amountCOP)} pagó: ${allocationSummary(allocations)}`
          : `El abono de ${formatCOP(payment.amountCOP)} vuelve a repartirse en proporción`,
        detail: {
          paymentId,
          amountCOP: payment.amountCOP,
          allocations: allocationDetail(allocations),
        },
      });
    }, this.txOptions);

    return this.getSale(ctx, id);
  }

  /**
   * Valida y normaliza lo que se quiere asignar a un abono de esta venta.
   * Devuelve las filas con el nombre del producto, listas para guardar y para
   * escribir en el histórico. `excludePaymentId` = el abono que se reasigna.
   */
  private async checkAllocations(
    tx: Prisma.TransactionClient,
    saleId: string,
    amountCOP: number,
    rows: PaymentAllocationDto[] | undefined,
    saleCode?: string,
    excludePaymentId?: string,
  ): Promise<CheckedAllocation[]> {
    if (!rows?.length) return [];
    const sale = await tx.retailSale.findUniqueOrThrow({
      where: { id: saleId },
      select: {
        totalCOP: true,
        discountCOP: true,
        shippingCOP: true,
        items: {
          select: {
            id: true,
            totalCOP: true,
            name: true,
            variantLabel: true,
            quantity: true,
          },
        },
        payments: {
          where: { voidedAt: null },
          select: {
            id: true,
            amountCOP: true,
            allocations: { select: { saleItemId: true, amountCOP: true } },
          },
        },
      },
    });
    const names = new Map(
      sale.items.map((item) => [
        item.id,
        `${item.quantity} × ${item.name}${item.variantLabel ? ` (${item.variantLabel})` : ''}`,
      ]),
    );
    const error = validateAllocations({
      sale,
      others: sale.payments.filter((p) => p.id !== excludePaymentId),
      amountCOP,
      allocations: rows,
      itemName: (itemId) => names.get(itemId) ?? 'Ese producto',
    });
    if (error) {
      throw new BadRequestException(saleCode ? `${saleCode}: ${error}` : error);
    }
    return rows.map((row) => ({
      saleItemId: row.saleItemId,
      amountCOP: row.amountCOP,
      label: names.get(row.saleItemId) ?? '',
    }));
  }

  /**
   * Anula un abono mal digitado.
   *
   * NO LO BORRA. La plata entró un día y eso no se reescribe; lo que se corrige
   * es el error de digitación, y el error también es parte del histórico. El
   * abono anulado deja de contar para el saldo pero sigue estando, con el motivo
   * y con quién lo anuló.
   */
  async voidPayment(
    ctx: TenantContext,
    id: string,
    paymentId: string,
    dto: VoidRetailSalePaymentDto,
  ) {
    await this.tenantHelper.assertScopedRecord('retailSale', ctx, id, 'Sale');

    const payment = await this.prisma.retailSalePayment.findFirst({
      where: { id: paymentId, saleId: id, tenantId: ctx.tenantId },
      select: { id: true, amountCOP: true, method: true, voidedAt: true },
    });
    if (!payment) {
      throw new BadRequestException('Ese abono no es de esta venta');
    }
    if (payment.voidedAt) {
      throw new BadRequestException('Ese abono ya está anulado');
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.retailSalePayment.update({
        where: { id: paymentId },
        data: {
          voidedAt: new Date(),
          voidedReason: dto.reason,
          voidedBy: ctx.userId,
          // Un crédito no se devuelve aquí: lo reversa la financiera.
          ...(dto.refundMethod && payment.method !== 'FINANCING'
            ? { refundedAt: new Date(), refundMethod: dto.refundMethod }
            : {}),
        },
      });

      // Si el abono anulado era de financiación, su comisión deja de ser un
      // gasto: la venta no ocurrió como se registró. Sin esto quedaría un
      // egreso huérfano hundiendo la utilidad del mes.
      if (payment.method === 'FINANCING') {
        await syncFinancingFeeExpense(tx, paymentId);
      }

      const { paidCOP, totalCOP } = await this.syncSalePayment(tx, id);

      await this.logSaleEvent(tx, ctx, id, {
        kind: 'PAYMENT_VOIDED',
        summary: `Abono anulado de ${formatCOP(payment.amountCOP)} · quedan ${formatCOP(totalCOP - paidCOP)}`,
        note: dto.reason,
        detail: {
          paymentId,
          amountCOP: payment.amountCOP,
          paidCOP,
          balanceCOP: totalCOP - paidCOP,
        },
      });
    }, this.txOptions);

    return this.getSale(ctx, id);
  }

  /**
   * Marca cobrada una venta: abona TODO el saldo que quede de una vez.
   *
   * Sigue existiendo con este nombre porque es la acción del mostrador —"ya me
   * pagó"— y no tiene por qué obligar a escribir el monto cuando paga completo.
   * Por dentro es un abono más, así que queda con su medio, su fecha y su nota
   * en el mismo histórico que los demás.
   */
  async paySale(ctx: TenantContext, id: string, dto: PayRetailSaleDto) {
    await this.tenantHelper.assertScopedRecord('retailSale', ctx, id, 'Sale');

    const existing = await this.prisma.retailSale.findUniqueOrThrow({
      where: { id },
      select: { status: true, totalCOP: true, paidCOP: true },
    });
    if (existing.status === 'VOIDED') {
      throw new BadRequestException(
        'La venta está anulada: no hay nada que cobrar',
      );
    }
    const balanceCOP = existing.totalCOP - existing.paidCOP;
    if (balanceCOP <= 0) {
      throw new BadRequestException('Esta venta ya figura como cobrada');
    }

    // El método puede cambiar entre que se fía y se cobra: se anotó "efectivo" y
    // terminó pagando por transferencia. Se guarda también en la venta porque es
    // lo que el recibo afirma.
    if (dto.paymentMethod) {
      await this.prisma.retailSale.update({
        where: { id },
        data: { paymentMethod: dto.paymentMethod },
      });
    }

    return this.addPayment(ctx, id, {
      amountCOP: balanceCOP,
      paymentMethod: dto.paymentMethod,
      note: dto.note,
      allocations: dto.allocations,
    });
  }

  /**
   * Devuelve una venta a "por cobrar": anula TODOS sus abonos vigentes.
   *
   * Es la corrección de un error de registro: se cobró en el sistema algo que en
   * realidad se fió. No toca inventario ni la fecha de venta.
   *
   * Existe porque la alternativa sería anular y volver a crear la venta, y eso
   * pierde el consecutivo, la fecha original y el histórico del cliente, además
   * de mover stock dos veces sin motivo. Para deshacer UN abono de varios está
   * `voidPayment`: esto los tumba todos.
   */
  async unpaySale(ctx: TenantContext, id: string, dto: PayRetailSaleDto) {
    await this.tenantHelper.assertScopedRecord('retailSale', ctx, id, 'Sale');

    const existing = await this.prisma.retailSale.findUniqueOrThrow({
      where: { id },
      select: { status: true, paidCOP: true },
    });
    if (existing.status === 'VOIDED') {
      throw new BadRequestException('La venta está anulada');
    }
    if (existing.paidCOP <= 0) {
      throw new BadRequestException(
        'Esta venta ya figura como pendiente de cobro',
      );
    }

    await this.prisma.$transaction(async (tx) => {
      const live = await tx.retailSalePayment.findMany({
        where: { saleId: id, voidedAt: null },
        select: { id: true, amountCOP: true },
      });
      await tx.retailSalePayment.updateMany({
        where: { saleId: id, voidedAt: null },
        data: {
          voidedAt: new Date(),
          voidedReason: dto.note ?? 'Se devolvió a por cobrar',
          voidedBy: ctx.userId,
        },
      });

      await this.syncSalePayment(tx, id);

      const total = live.reduce((sum, row) => sum + row.amountCOP, 0);
      await this.logSaleEvent(tx, ctx, id, {
        kind: 'PAYMENT_VOIDED',
        summary:
          live.length === 1
            ? `Vuelve a por cobrar: se anuló el abono de ${formatCOP(total)}`
            : `Vuelve a por cobrar: se anularon ${live.length} abonos por ${formatCOP(total)}`,
        note: dto.note,
        detail: { voidedCount: live.length, amountCOP: total },
      });
    }, this.txOptions);

    return this.getSale(ctx, id);
  }

  /** Una anotación a mano en el histórico. No cambia ningún número. */
  async addSaleNote(
    ctx: TenantContext,
    id: string,
    dto: CreateRetailSaleNoteDto,
  ) {
    await this.tenantHelper.assertScopedRecord('retailSale', ctx, id, 'Sale');
    await this.prisma.$transaction(
      (tx) =>
        this.logSaleEvent(tx, ctx, id, {
          kind: 'NOTE',
          summary: 'Anotación',
          note: dto.note,
        }),
      this.txOptions,
    );
    return this.getSale(ctx, id);
  }

  /**
   * El histórico de la venta, del hecho más viejo al más nuevo.
   *
   * En orden ascendente porque se lee como una historia —se registró, se abonó,
   * se corrigió la fecha— y al revés obliga a leer de abajo hacia arriba para
   * entender qué pasó primero.
   */
  async listEvents(ctx: TenantContext, id: string) {
    await this.tenantHelper.assertScopedRecord('retailSale', ctx, id, 'Sale');
    const events = await this.prisma.retailSaleEvent.findMany({
      where: { saleId: id },
      orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
    });
    return events.map((event) => ({
      id: event.id,
      kind: event.kind,
      summary: event.summary,
      note: event.note,
      detail: event.detail,
      userName: event.userName,
      occurredAt: event.occurredAt,
    }));
  }

  /**
   * Recalcula lo abonado y el estado de cobro desde los abonos vigentes.
   *
   * EL ESTADO NO SE ESCRIBE A MANO EN NINGÚN LADO. Es la conclusión de sumar los
   * abonos: si estado y plata se escribieran por separado terminarían
   * contradiciéndose, y una venta diría "cobrada" con saldo pendiente. Los
   * anulados no cuentan; siguen en el histórico, no en la suma.
   *
   * Es público porque el envío también lo necesita: cargarle o quitarle el flete
   * a una venta le cambia el TOTAL, y con el total cambia si lo abonado alcanza
   * o no. Sin volver a pasar por aquí, una venta con abonos podría quedar
   * diciendo "cobrada" después de que le subieran el precio.
   */
  async syncSalePayment(tx: Prisma.TransactionClient, id: string) {
    const sale = await tx.retailSale.findUniqueOrThrow({
      where: { id },
      select: {
        totalCOP: true,
        payments: {
          where: { voidedAt: null },
          orderBy: { paidAt: 'asc' },
          select: { amountCOP: true, paidAt: true },
        },
      },
    });

    const paidCOP = sale.payments.reduce((sum, row) => sum + row.amountCOP, 0);
    // Una venta que quedó en 0 (descuento del 100%) no le debe nada a nadie: sin
    // esto se quedaba para siempre en Por cobrar con saldo $0.
    const complete = paidCOP >= sale.totalCOP;

    await tx.retailSale.update({
      where: { id },
      data: {
        paidCOP,
        paymentStatus: complete ? 'PAID' : paidCOP > 0 ? 'PARTIAL' : 'PENDING',
        // La fecha de cobro es la del abono que lo COMPLETÓ: es el día en que la
        // venta terminó de entrar. Mientras quede saldo no hay fecha de cobro.
        paidAt: complete
          ? (sale.payments[sale.payments.length - 1]?.paidAt ?? new Date())
          : null,
      },
    });

    return { paidCOP, totalCOP: sale.totalCOP };
  }

  /**
   * Escribe un hecho en el histórico de la venta.
   *
   * El resumen se congela ya escrito: el histórico de una venta vieja tiene que
   * seguir diciendo lo que decía aunque la lógica cambie después. Y el autor se
   * guarda por nombre además de por id, porque el histórico no puede depender de
   * que el usuario siga existiendo.
   */
  private logSaleEvent(
    tx: Prisma.TransactionClient,
    ctx: TenantContext,
    saleId: string,
    event: {
      kind: RetailSaleEventKind;
      summary: string;
      note?: string | null;
      detail?: Prisma.InputJsonValue;
      occurredAt?: Date;
    },
  ) {
    return tx.retailSaleEvent.create({
      data: {
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        saleId,
        kind: event.kind,
        summary: event.summary,
        note: event.note ?? null,
        ...(event.detail !== undefined ? { detail: event.detail } : {}),
        userId: ctx.userId,
        userName: ctx.name,
        ...(event.occurredAt ? { occurredAt: event.occurredAt } : {}),
      },
    });
  }

  /**
   * Corrige el día de una venta ya registrada.
   *
   * EL CASO. Se vendió ayer y no hubo tiempo de meterla; se digita hoy y queda
   * pesando en el día equivocado, porque finanzas cuenta las ventas por
   * `soldAt`. Sin esto la única salida era anular y volver a digitar, que mueve
   * el inventario dos veces y le cambia el consecutivo al cliente.
   *
   * SE PUEDE AUNQUE LA VENTA ESTÉ COBRADA Y ENTREGADA. Corregir la fecha no es
   * deshacer nada: la venta ocurrió igual, lo único que estaba mal era el día
   * anotado. Bloquearlo al cerrar dejaría el error escrito para siempre, que es
   * justo lo contrario de tener claridad.
   *
   * QUÉ SE MUEVE CON ELLA. El sello de cobro y el de entrega, cuando estaban
   * puestos EL MISMO DÍA que la venta: eran el reflejo de "se vendió, se cobró y
   * se entregó de una", así que si el día era otro, era otro para los tres. Un
   * fiado que se cobró después mantiene su fecha de cobro: esa plata sí entró
   * ese otro día.
   *
   * LO QUE NO SE MUEVE: los movimientos de inventario ya escritos en el kardex y
   * el arqueo de caja en el que se digitó. El stock salió el día que se digitó
   * —eso pasó de verdad— y el arqueo cuadra contra lo que hubo en la gaveta ese
   * día. Corregir la fecha de la venta no puede reescribir esos dos hechos.
   */
  async updateSaleDate(
    ctx: TenantContext,
    id: string,
    dto: UpdateRetailSaleDateDto,
  ) {
    await this.tenantHelper.assertScopedRecord('retailSale', ctx, id, 'Sale');

    const existing = await this.prisma.retailSale.findUniqueOrThrow({
      where: { id },
      select: {
        status: true,
        note: true,
        soldAt: true,
        paidAt: true,
        deliveredAt: true,
        customerId: true,
      },
    });
    if (existing.status === 'VOIDED') {
      throw new BadRequestException(
        'La venta está anulada: no hay fecha que corregir',
      );
    }

    const soldAt = this.resolveSoldAt(dto.soldAt);
    if (calendarDayCO(soldAt) === calendarDayCO(existing.soldAt)) {
      throw new BadRequestException('La venta ya está en ese día');
    }

    const sameDay = (stamp: Date | null) =>
      stamp !== null && calendarDayCO(stamp) === calendarDayCO(existing.soldAt);

    const trace = [
      `Fecha corregida: ${calendarDayCO(existing.soldAt)} → ${calendarDayCO(soldAt)}`,
      dto.reason,
    ]
      .filter(Boolean)
      .join(' · ');

    await this.prisma.$transaction(async (tx) => {
      await tx.retailSale.update({
        where: { id },
        data: {
          soldAt,
          ...(sameDay(existing.paidAt) ? { paidAt: soldAt } : {}),
          ...(sameDay(existing.deliveredAt) ? { deliveredAt: soldAt } : {}),
          note: [existing.note, trace].filter(Boolean).join(' · '),
        },
      });
      await this.logSaleEvent(tx, ctx, id, {
        kind: 'DATE_CHANGED',
        summary: `Fecha corregida: ${calendarDayCO(existing.soldAt)} → ${calendarDayCO(soldAt)}`,
        note: dto.reason,
        detail: {
          fromDay: calendarDayCO(existing.soldAt),
          toDay: calendarDayCO(soldAt),
        },
      });
    }, this.txOptions);

    // La última compra del cliente es la fecha de la venta, no la de digitación.
    if (existing.customerId) {
      await this.refreshLastPurchase(this.prisma, existing.customerId);
    }

    return this.getSale(ctx, id);
  }

  /**
   * Cambia (o pone) el cliente de una venta ya registrada.
   *
   * EL CASO. Se cobró de afán sin asociar a nadie, o se eligió mal de la lista.
   * Sin esto la única salida era anular y volver a digitar: mueve el inventario
   * dos veces y le cambia el consecutivo al cliente.
   *
   * LO QUE HACE DIFÍCIL ESTO no es cambiar el campo, es que el histórico de
   * compras de un cliente —cuánto lleva gastado, cuántas compras, cuándo fue la
   * última— está guardado en el cliente, no calculado. Así que hay que restarle
   * al que sale y sumarle al que entra, y recalcular la última compra de ambos:
   * si la venta que se mueve era justo la última del cliente viejo, su "última
   * compra" pasa a ser otra.
   *
   * NO TOCA UNA VENTA ANULADA: sus totales ya se le habían restado al cliente al
   * anularla, y volver a restarlos dejaría el histórico en negativo.
   */
  async updateSaleCustomer(
    ctx: TenantContext,
    id: string,
    dto: UpdateRetailSaleCustomerDto,
  ) {
    await this.tenantHelper.assertScopedRecord('retailSale', ctx, id, 'Sale');

    const existing = await this.prisma.retailSale.findUniqueOrThrow({
      where: { id },
      select: {
        status: true,
        customerId: true,
        totalCOP: true,
        customer: { select: { name: true } },
      },
    });
    if (existing.status === 'VOIDED') {
      throw new BadRequestException(
        'La venta está anulada: cambiarle el cliente no corregiría nada',
      );
    }

    // La ganancia y sus descuentos son de una persona concreta: moverle el
    // cliente por debajo dejaría la deuda de uno rebajada con la ganancia de otro.
    const commissions = await this.prisma.retailSale.findUniqueOrThrow({
      where: { id },
      select: {
        commission: { select: { id: true } },
        _count: { select: { commissionDiscounts: true } },
      },
    });
    if (commissions.commission || commissions._count.commissionDiscounts > 0) {
      throw new BadRequestException(
        'Esta venta tiene ganancia de vendedor: quítala primero desde la cuenta del cliente',
      );
    }

    const nextId = dto.customerId ?? null;
    if (nextId === existing.customerId) {
      throw new BadRequestException('La venta ya está con ese cliente');
    }

    let nextName: string | null = null;
    if (nextId) {
      const next = await this.prisma.retailCustomer.findFirst({
        where: { id: nextId, tenantId: ctx.tenantId, branchId: ctx.branchId },
        select: { name: true },
      });
      if (!next) {
        throw new BadRequestException('Ese cliente no existe en esta tienda');
      }
      nextName = next.name;
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.retailSale.update({
        where: { id },
        data: { customerId: nextId },
      });

      // Al que sale se le quita lo que esta venta le sumaba; al que entra se le
      // pone. Se hace después de mover la venta para que el recálculo de la
      // última compra lea el estado ya nuevo.
      if (existing.customerId) {
        await tx.retailCustomer.update({
          where: { id: existing.customerId },
          data: {
            totalSpentCOP: { decrement: existing.totalCOP },
            salesCount: { decrement: 1 },
          },
        });
        await this.refreshLastPurchase(tx, existing.customerId);
      }
      if (nextId) {
        await tx.retailCustomer.update({
          where: { id: nextId },
          data: {
            totalSpentCOP: { increment: existing.totalCOP },
            salesCount: { increment: 1 },
          },
        });
        await this.refreshLastPurchase(tx, nextId);
      }

      const from = existing.customer?.name ?? 'sin cliente';
      const to = nextName ?? 'sin cliente';
      await this.logSaleEvent(tx, ctx, id, {
        kind: 'CUSTOMER_CHANGED',
        summary: `Cliente: ${from} → ${to}`,
        note: dto.reason,
        detail: {
          fromCustomerId: existing.customerId,
          toCustomerId: nextId,
          amountCOP: existing.totalCOP,
        },
      });
    }, this.txOptions);

    return this.getSale(ctx, id);
  }

  /**
   * Recalcula la fecha de última compra de un cliente desde sus ventas.
   *
   * No se puede arrastrar a mano: si la venta que se movió era justo la última,
   * la fecha guardada apunta a algo que ya no le pertenece.
   */
  private async refreshLastPurchase(
    tx: Prisma.TransactionClient,
    customerId: string,
  ) {
    const last = await tx.retailSale.findFirst({
      where: { customerId, status: 'COMPLETED' },
      orderBy: { soldAt: 'desc' },
      select: { soldAt: true },
    });
    await tx.retailCustomer.update({
      where: { id: customerId },
      data: { lastPurchaseAt: last?.soldAt ?? null },
    });
  }

  /**
   * El instante en que se vendió, a partir de lo que mandó la pantalla.
   *
   * Una cadena 'YYYY-MM-DD' se parsea como UTC por spec, así que "3 de
   * septiembre" en Colombia se volvería el 2 a las 7 de la noche y la venta
   * caería en el día anterior. Por eso el día suelto se ancla a la HORA ACTUAL
   * en Colombia: cae dentro del día que se pidió y conserva un orden razonable
   * frente a las otras ventas de ese día.
   *
   * El futuro se rechaza: una venta que todavía no ocurrió no tiene por qué
   * estar en el sistema, y como el ingreso pesa por esta fecha, dejarla pasar
   * escondería plata en un día que nadie mira.
   */
  private resolveSoldAt(value?: string): Date {
    if (!value) return new Date();

    const now = new Date();
    const parsed = DATE_ONLY_RE.test(value)
      ? new Date(`${value}T${clockTimeCO(now)}${CO_UTC_OFFSET}`)
      : new Date(value);

    if (Number.isNaN(parsed.getTime())) {
      throw new BadRequestException(`Fecha inválida: ${value}`);
    }
    if (calendarDayCO(parsed) > calendarDayCO(now)) {
      throw new BadRequestException(
        'No se puede fechar una venta en el futuro',
      );
    }
    return parsed;
  }

  /**
   * Corrige los productos de una venta ya registrada.
   *
   * EL CASO. El cliente aparta dos kits y un splash, la venta queda por cobrar,
   * y cuando pasa a pagar decide que el splash no. Hasta ahora la única salida
   * era registrar una DEVOLUCIÓN, y eso escribe algo que no pasó: que se le
   * devolvió una plata que nunca entró. Además no ajusta el saldo, así que la
   * bandeja de cobros seguía pidiéndole el total viejo.
   *
   * EL CUERPO DESCRIBE CÓMO QUEDA LA VENTA, no lo que cambia. Las líneas que no
   * vengan se eliminan. Es más simple de razonar que un diff y hace imposible la
   * clase de error en que el cliente manda una operación y el servidor aplica
   * otra.
   *
   * SE PUEDE AUNQUE LA VENTA ESTÉ COBRADA. Un error se corrige donde está: dejar
   * la venta congelada en cuanto entra plata obliga a inventar una devolución
   * para arreglarla, que es exactamente el problema del que venimos. Si la
   * edición deja el total por debajo de lo ya pagado, la diferencia es plata que
   * el negocio le debe al cliente: se anulan los abonos que sobran —dejan de
   * contar como ingreso, que es lo correcto— y se reescribe el que quede a
   * medias. Por eso `refundMethod` es obligatorio en ese caso.
   *
   * LO QUE MUEVE INVENTARIO ES LO ENTREGADO, no lo vendido. Bajar de 2 a 1 una
   * línea que ya salió reingresa una unidad; bajarla en una venta pendiente que
   * nunca salió no mueve nada, porque esa mercancía jamás se descontó.
   *
   * LO QUE NO HACE: tocar una línea que ya tiene devolución vigente. Esa
   * mercancía volvió por su propio camino y con su propio documento; corregir la
   * venta por debajo de lo devuelto contaría el reingreso dos veces. Primero se
   * anula la devolución.
   */
  async updateSaleItems(
    ctx: TenantContext,
    id: string,
    dto: UpdateRetailSaleItemsDto,
  ) {
    await this.tenantHelper.assertScopedRecord('retailSale', ctx, id, 'Sale');

    await this.prisma.$transaction(async (tx) => {
      const sale = await tx.retailSale.findUniqueOrThrow({
        where: { id },
        include: {
          items: true,
          payments: { where: { voidedAt: null }, orderBy: { paidAt: 'asc' } },
        },
      });
      if (sale.status === 'VOIDED') {
        throw new BadRequestException(
          'La venta está anulada: no se pueden editar sus productos',
        );
      }

      // Cuánto de cada línea ya volvió por una devolución VIGENTE. Una anulada
      // no cuenta: su mercancía ya salió de nuevo cuando se anuló.
      const returnedRows = await tx.retailSaleReturnItem.findMany({
        where: {
          direction: 'IN',
          return: { saleId: id, voidedAt: null },
        },
        select: { saleItemId: true, quantity: true },
      });
      const returnedByItem = new Map<string, number>();
      for (const row of returnedRows) {
        if (!row.saleItemId) continue;
        returnedByItem.set(
          row.saleItemId,
          (returnedByItem.get(row.saleItemId) ?? 0) + row.quantity,
        );
      }

      const itemById = new Map(sale.items.map((item) => [item.id, item]));
      const seen = new Set<string>();
      for (const line of dto.items) {
        if (!line.saleItemId) continue;
        if (!itemById.has(line.saleItemId)) {
          throw new BadRequestException(
            'Hay una línea que no pertenece a esta venta',
          );
        }
        if (seen.has(line.saleItemId)) {
          throw new BadRequestException(
            'La misma línea viene dos veces: júntalas en una sola',
          );
        }
        seen.add(line.saleItemId);
      }

      // LOS PRODUCTOS SE CARGAN DE LAS DOS LISTAS, no solo de la que queda.
      //
      // La línea que se quita NO viene en `dto.items` —quitarla es justamente no
      // mandarla— pero es la que tiene que devolver mercancía al inventario. Con
      // el mapa armado solo desde el cuerpo, `applyStockDelta` no encontraba ese
      // producto, lo saltaba EN SILENCIO por `if (!product?.trackStock) continue`
      // y la unidad no volvía al stock: la venta bajaba de precio y el
      // inventario quedaba corto, sin un solo movimiento que lo explicara.
      const dtoProductIds = [
        ...new Set(dto.items.map((line) => line.productId)),
      ];
      const productIds = [
        ...new Set([
          ...dtoProductIds,
          ...sale.items.map((item) => item.productId),
        ]),
      ];
      const products = await tx.retailProduct.findMany({
        where: {
          id: { in: productIds },
          tenantId: ctx.tenantId,
          branchId: ctx.branchId,
        },
      });
      const byId = new Map(products.map((product) => [product.id, product]));
      // Solo se exige que exista lo que SIGUE en la venta. Un producto que se
      // está quitando puede estar archivado y da igual: la unidad física vuelve
      // al estante aunque su ficha ya no se venda.
      for (const id of dtoProductIds) {
        const product = byId.get(id);
        if (!product || product.deletedAt) {
          throw new BadRequestException(
            'Hay productos que no existen en esta tienda',
          );
        }
      }
      const variants = await tx.retailProductVariant.findMany({
        where: { productId: { in: productIds } },
      });
      const variantById = new Map(
        variants.map((variant) => [variant.id, variant]),
      );

      // ── Cómo queda cada línea ────────────────────────────────────────────
      type Resolved = {
        saleItemId: string | null;
        productId: string;
        variantId: string | null;
        variantLabel: string | null;
        name: string;
        sku: string | null;
        quantity: number;
        deliveredQty: number;
        unitPriceCOP: number;
        unitCostCOP: number;
        discountCOP: number;
        totalCOP: number;
        locationId: string | null;
      };

      const saleWasDelivered = sale.deliveryStatus !== 'PENDING';
      const resolved: Resolved[] = dto.items.map((line) => {
        const product = byId.get(line.productId)!;
        const existing = line.saleItemId
          ? itemById.get(line.saleItemId)!
          : null;

        if (existing && existing.productId !== line.productId) {
          throw new BadRequestException(
            'No se puede cambiar el producto de una línea: quítala y agrega la nueva',
          );
        }

        const returned = existing ? (returnedByItem.get(existing.id) ?? 0) : 0;
        if (returned > 0 && line.quantity < returned) {
          throw new BadRequestException(
            `"${existing!.name}" tiene ${returned} unidad(es) devuelta(s): ` +
              'anula la devolución antes de bajar la cantidad',
          );
        }

        const variantId = line.variantId ?? existing?.variantId ?? null;
        // NO se exige el valor acá. El valor solo hace falta cuando hay que
        // SACAR más mercancía, y eso se sabe más abajo, comparando lo entregado
        // antes contra lo entregado después.
        //
        // Exigirlo siempre rompía la corrección de ventas viejas: una línea
        // registrada antes de que el producto repartiera por opción tiene
        // `variantId` en NULL para siempre, así que cambiar el flete —que no
        // mueve una sola unidad— quedaba bloqueado pidiendo un aroma que esa
        // venta nunca tuvo.
        const variant = variantId ? variantById.get(variantId) : undefined;
        if (variantId && (!variant || variant.productId !== product.id)) {
          throw new BadRequestException(
            `La opción elegida no pertenece a "${product.name}"`,
          );
        }

        const unitPriceCOP =
          line.unitPriceCOP ?? existing?.unitPriceCOP ?? product.priceCOP;
        const discountCOP = line.discountCOP ?? existing?.discountCOP ?? 0;
        const totalCOP = unitPriceCOP * line.quantity - discountCOP;
        if (totalCOP < 0) {
          throw new BadRequestException(
            `El descuento de "${product.name}" supera el valor de la línea`,
          );
        }

        return {
          saleItemId: existing?.id ?? null,
          productId: product.id,
          variantId,
          variantLabel: variant?.label ?? existing?.variantLabel ?? null,
          name: existing?.name ?? product.name,
          sku: existing?.sku ?? product.sku,
          quantity: line.quantity,
          // Lo entregado nunca puede superar lo vendido. En una línea nueva
          // sobre una venta ya entregada, el cliente se lo lleva ahora.
          deliveredQty: existing
            ? Math.min(existing.deliveredQty, line.quantity)
            : saleWasDelivered
              ? line.quantity
              : 0,
          unitPriceCOP,
          // El costo de una línea que ya existe NO se recalcula: quedó
          // congelado el día de la venta y ese es el que mide la utilidad.
          unitCostCOP: existing?.unitCostCOP ?? costingCostCOP(product),
          discountCOP,
          totalCOP,
          locationId: line.locationId ?? existing?.locationId ?? null,
        };
      });

      const removed = sale.items.filter((item) => !seen.has(item.id));
      for (const item of removed) {
        const returned = returnedByItem.get(item.id) ?? 0;
        if (returned > 0) {
          throw new BadRequestException(
            `"${item.name}" tiene una devolución vigente: anúlala antes de quitar la línea`,
          );
        }
      }

      // ── Qué se mueve en inventario ───────────────────────────────────────
      // Solo cuenta lo ENTREGADO: es lo único que salió de la estantería.
      const outBefore = new Map<string, number>();
      for (const item of sale.items) {
        if (item.deliveredQty <= 0) continue;
        const key = stockKey(item.productId, item.variantId);
        outBefore.set(key, (outBefore.get(key) ?? 0) + item.deliveredQty);
      }
      const outAfter = new Map<string, number>();
      for (const line of resolved) {
        if (line.deliveredQty <= 0) continue;
        const key = stockKey(line.productId, line.variantId);
        outAfter.set(key, (outAfter.get(key) ?? 0) + line.deliveredQty);
      }

      /** Con qué costo salió cada grupo: es con el que tiene que volver. */
      const returnUnitCostByKey = new Map<string, number>();
      for (const item of sale.items) {
        returnUnitCostByKey.set(
          stockKey(item.productId, item.variantId),
          item.unitCostCOP,
        );
      }
      const preferredLocationByKey = new Map<string, string | null>();
      for (const line of resolved) {
        if (!line.locationId) continue;
        preferredLocationByKey.set(
          stockKey(line.productId, line.variantId),
          line.locationId,
        );
      }

      const extraOut = new Map<string, number>();
      const backIn = new Map<string, number>();
      for (const key of new Set([...outBefore.keys(), ...outAfter.keys()])) {
        const delta = (outAfter.get(key) ?? 0) - (outBefore.get(key) ?? 0);
        if (delta > 0) extraOut.set(key, delta);
        if (delta < 0) backIn.set(key, -delta);
      }

      // Lo que sale de más se valida como cualquier venta: no se puede entregar
      // mercancía que no hay.
      const extraByProduct = new Map<string, number>();
      for (const [key, quantity] of extraOut) {
        const { productId } = splitStockKey(key);
        extraByProduct.set(
          productId,
          (extraByProduct.get(productId) ?? 0) + quantity,
        );
      }
      for (const [productId, quantity] of extraByProduct) {
        const product = byId.get(productId)!;
        if (!product.isActive) {
          throw new BadRequestException(`"${product.name}" no está disponible`);
        }
        if (product.trackStock && product.stock < quantity) {
          throw new BadRequestException(
            `Stock insuficiente de "${product.name}": hay ${product.stock}, faltan ${quantity}`,
          );
        }
      }
      for (const [key, quantity] of extraOut) {
        const { productId, variantId } = splitStockKey(key);
        const product = byId.get(productId)!;
        if (!product.trackStock) continue;
        // AQUÍ sí es obligatorio: va a salir mercancía y hay que saber de qué
        // fila de inventario descontarla. Solo aplica a lo que sale de más.
        if (!variantId && product.stockOptionId) {
          throw new BadRequestException(
            `"${product.name}" reparte existencias por opción: indica de cuál salen las ${quantity} unidad(es) que agregaste`,
          );
        }
        if (!variantId) continue;
        const variant = variantById.get(variantId)!;
        if (variant.stock < quantity) {
          throw new BadRequestException(
            `Stock insuficiente de "${byId.get(productId)!.name} · ${variant.label}": ` +
              `hay ${variant.stock}, faltan ${quantity}`,
          );
        }
      }

      const editLabel = 'Corrección de los productos de la venta';
      if (backIn.size > 0) {
        await this.applyStockDelta(
          tx,
          ctx,
          id,
          backIn,
          byId,
          1,
          returnUnitCostByKey,
          undefined,
          editLabel,
        );
      }
      if (extraOut.size > 0) {
        await this.applyStockDelta(
          tx,
          ctx,
          id,
          extraOut,
          byId,
          -1,
          undefined,
          preferredLocationByKey,
          editLabel,
        );
      }

      // ── Escribir las líneas ──────────────────────────────────────────────
      if (removed.length > 0) {
        await tx.retailSaleItem.deleteMany({
          where: { id: { in: removed.map((item) => item.id) } },
        });
      }
      for (const line of resolved) {
        if (line.saleItemId) {
          await tx.retailSaleItem.update({
            where: { id: line.saleItemId },
            data: {
              quantity: line.quantity,
              deliveredQty: line.deliveredQty,
              unitPriceCOP: line.unitPriceCOP,
              discountCOP: line.discountCOP,
              totalCOP: line.totalCOP,
              variantId: line.variantId,
              variantLabel: line.variantLabel,
              ...(line.locationId ? { locationId: line.locationId } : {}),
            },
          });
          continue;
        }
        await tx.retailSaleItem.create({
          data: {
            saleId: id,
            productId: line.productId,
            variantId: line.variantId,
            variantLabel: line.variantLabel,
            name: line.name,
            sku: line.sku,
            quantity: line.quantity,
            deliveredQty: line.deliveredQty,
            unitPriceCOP: line.unitPriceCOP,
            unitCostCOP: line.unitCostCOP,
            discountCOP: line.discountCOP,
            totalCOP: line.totalCOP,
            locationId: line.locationId,
          },
        });
      }

      // ── Recalcular la venta ──────────────────────────────────────────────
      const subtotalCOP = resolved.reduce(
        (sum, line) => sum + line.totalCOP,
        0,
      );
      const saleDiscountCOP = dto.discountCOP ?? sale.discountCOP;
      // La ganancia del vendedor va dentro del descuento y tiene su propio
      // registro: bajar de ahí la borraría a medias.
      if (saleDiscountCOP < sale.discountCOP) {
        const commissions = await tx.retailCommissionDiscount.aggregate({
          where: { saleId: id },
          _sum: { amountCOP: true },
        });
        if (saleDiscountCOP < (commissions._sum.amountCOP ?? 0)) {
          throw new BadRequestException(
            'Ese descuento incluye la ganancia del vendedor: quítala desde la cuenta del cliente',
          );
        }
      }
      // El flete va DENTRO del total porque es plata que el cliente debe igual
      // que la mercancía. Se corrige acá y en ningún otro lado: el flujo del
      // envío deja intacta toda venta ya cobrada (`if (paymentStatus === 'PAID')
      // continue`), así que un flete mal cargado a una venta cobrada no tenía
      // forma de deshacerse. No toca el costo de la guía, que es gasto aparte.
      const shippingCOP = dto.shippingCOP ?? sale.shippingCOP;
      const totalCOP = subtotalCOP - saleDiscountCOP + shippingCOP;
      if (totalCOP < 0) {
        throw new BadRequestException(
          'El descuento supera el total de la venta',
        );
      }
      const costCOP = resolved.reduce(
        (sum, line) => sum + line.unitCostCOP * line.quantity,
        0,
      );
      const fullyDelivered = resolved.every(
        (line) => line.deliveredQty >= line.quantity,
      );

      await tx.retailSale.update({
        where: { id },
        data: {
          subtotalCOP,
          discountCOP: saleDiscountCOP,
          shippingCOP,
          totalCOP,
          costCOP,
          deliveryStatus: fullyDelivered ? 'DELIVERED' : 'PENDING',
          deliveredAt: fullyDelivered ? (sale.deliveredAt ?? new Date()) : null,
        },
      });

      // ── Reconciliar la plata ─────────────────────────────────────────────
      const paidCOP = sale.payments.reduce(
        (sum, payment) => sum + payment.amountCOP,
        0,
      );
      let refundedCOP = 0;
      if (paidCOP > totalCOP) {
        if (!dto.refundMethod) {
          throw new BadRequestException(
            `La venta queda en ${formatCOP(totalCOP)} y el cliente ya pagó ` +
              `${formatCOP(paidCOP)}: indica con qué se le devuelven ` +
              `${formatCOP(paidCOP - totalCOP)}`,
          );
        }
        refundedCOP = paidCOP - totalCOP;

        // FINANCIACIÓN: NO SE TOCA DESDE ACÁ. Un abono financiado lleva la
        // comisión congelada, el giro pendiente y un gasto encadenado
        // (`syncFinancingFeeExpense`). Anularlo aquí dejaría ese gasto huérfano
        // hundiendo la utilidad del mes, y reescribir el que queda a medias
        // exigiría volver a congelar términos sobre el monto nuevo. Eso es una
        // operación propia, no un efecto secundario de corregir productos.
        const financedToVoid = sale.payments.some(
          (payment) => payment.method === 'FINANCING',
        );
        if (financedToVoid) {
          throw new BadRequestException(
            'Esta venta se pagó con financiación: anula primero el abono ' +
              'financiado (queda su comisión por deshacer) y después corrige ' +
              'los productos',
          );
        }

        // Se anulan los abonos más recientes primero: es la plata que menos
        // tiempo lleva contada y la que el cliente acaba de entregar.
        let pending = refundedCOP;
        const newestFirst = [...sale.payments].reverse();
        for (const payment of newestFirst) {
          if (pending <= 0) break;
          await tx.retailSalePayment.update({
            where: { id: payment.id },
            data: {
              voidedAt: new Date(),
              voidedReason: `Se corrigieron los productos de la venta: ${dto.reason}`,
              voidedBy: ctx.userId,
            },
          });
          if (payment.amountCOP > pending) {
            // El abono solo sobraba en parte: se reescribe por lo que sí cubre.
            await tx.retailSalePayment.create({
              data: {
                tenantId: ctx.tenantId,
                branchId: ctx.branchId,
                saleId: id,
                amountCOP: payment.amountCOP - pending,
                method: payment.method,
                paidAt: payment.paidAt,
                settledAt: payment.settledAt,
                note: `Reemplaza el abono corregido al editar la venta`,
                userId: ctx.userId,
                userName: ctx.name,
                cashSessionId: payment.cashSessionId,
                groupId: payment.groupId,
              },
            });
          }
          pending -= payment.amountCOP;
        }
      }
      // ── Corregir con qué se pagó ─────────────────────────────────────────
      // "Marqué transferencia y fue efectivo". El medio vive en DOS sitios: en
      // la venta, que es lo que se lee en el recibo, y en cada abono, que es de
      // donde finanzas saca el desglose por medio y el arqueo saca lo que
      // debería haber en la gaveta. Corregir solo uno deja las dos pantallas
      // contándose historias distintas.
      let methodChanged = false;
      if (dto.paymentMethod && dto.paymentMethod !== sale.paymentMethod) {
        // Un abono financiado lleva comisión y fecha de giro congeladas, y su
        // gasto encadenado. Cambiarle el medio desde acá dejaría esa comisión
        // colgando de un pago que ya no es de financiación.
        const financed = sale.payments.some(
          (payment) => payment.method === 'FINANCING',
        );
        if (financed || dto.paymentMethod === 'FINANCING') {
          throw new BadRequestException(
            'La financiación congela comisión y giro: su medio no se corrige acá',
          );
        }
        methodChanged = true;
        await tx.retailSale.update({
          where: { id },
          data: { paymentMethod: dto.paymentMethod },
        });
        await tx.retailSalePayment.updateMany({
          where: { saleId: id, voidedAt: null },
          data: { method: dto.paymentMethod },
        });
      }

      await this.syncSalePayment(tx, id);

      // Lo que el cliente lleva gastado tiene que seguir el total real.
      if (sale.customerId && totalCOP !== sale.totalCOP) {
        await tx.retailCustomer.update({
          where: { id: sale.customerId },
          data: {
            totalSpentCOP: { increment: totalCOP - sale.totalCOP },
          },
        });
      }

      const before = sale.items.reduce((sum, item) => sum + item.quantity, 0);
      const after = resolved.reduce((sum, line) => sum + line.quantity, 0);
      const diff = totalCOP - sale.totalCOP;
      await this.logSaleEvent(tx, ctx, id, {
        kind: 'ITEMS_EDITED',
        summary:
          (before === after && saleDiscountCOP !== sale.discountCOP
            ? 'Venta corregida: '
            : `Productos corregidos: ${before} → ${after} unidad(es), `) +
          `${formatCOP(sale.totalCOP)} → ${formatCOP(totalCOP)}` +
          (shippingCOP !== sale.shippingCOP
            ? ` · flete ${formatCOP(sale.shippingCOP)} → ${formatCOP(shippingCOP)}`
            : '') +
          (saleDiscountCOP !== sale.discountCOP
            ? ` · descuento ${formatCOP(sale.discountCOP)} → ${formatCOP(saleDiscountCOP)}`
            : '') +
          (methodChanged
            ? ` · medio corregido a ${PAYMENT_METHOD_LABEL[dto.paymentMethod!]}`
            : '') +
          (refundedCOP > 0
            ? ` · se le devuelven ${formatCOP(refundedCOP)} (${PAYMENT_METHOD_LABEL[dto.refundMethod!]})`
            : ''),
        note: dto.reason,
        detail: {
          totalBeforeCOP: sale.totalCOP,
          totalCOP,
          diffCOP: diff,
          unitsBefore: before,
          units: after,
          ...(shippingCOP !== sale.shippingCOP
            ? { shippingBeforeCOP: sale.shippingCOP, shippingCOP }
            : {}),
          ...(saleDiscountCOP !== sale.discountCOP
            ? {
                discountBeforeCOP: sale.discountCOP,
                discountCOP: saleDiscountCOP,
              }
            : {}),
          ...(methodChanged
            ? {
                paymentMethodBefore: sale.paymentMethod,
                paymentMethod: dto.paymentMethod,
              }
            : {}),
          ...(refundedCOP > 0
            ? { refundedCOP, refundMethod: dto.refundMethod }
            : {}),
        },
      });
    }, this.txOptions);

    return this.getSale(ctx, id);
  }

  /**
   * Anula una devolución mal registrada.
   *
   * POR QUÉ HACE FALTA. Sin `updateSaleItems` la devolución era la única
   * herramienta a mano para corregir una venta, y se usó para eso. El resultado
   * es un documento que afirma que salió plata de la caja por mercancía que el
   * cliente nunca pagó. Ese documento no se puede borrar —se registró, y eso es
   * un hecho— pero sí dejar de contar.
   *
   * QUÉ DESHACE. La mercancía que había vuelto vuelve a salir, y la que se
   * entregó a cambio regresa al inventario. El `returnedQty` de cada línea baja,
   * que es lo que libera a la venta para poder editarse.
   */
  async voidReturn(
    ctx: TenantContext,
    saleId: string,
    returnId: string,
    dto: VoidRetailSaleReturnDto,
  ) {
    await this.tenantHelper.assertScopedRecord(
      'retailSale',
      ctx,
      saleId,
      'Sale',
    );

    await this.prisma.$transaction(async (tx) => {
      const record = await tx.retailSaleReturn.findUniqueOrThrow({
        where: { id: returnId },
        include: { items: true },
      });
      if (record.saleId !== saleId || record.tenantId !== ctx.tenantId) {
        throw new BadRequestException(
          'Esa devolución no pertenece a esta venta',
        );
      }
      if (record.voidedAt) {
        throw new BadRequestException('La devolución ya está anulada');
      }

      // Lo que entró vuelve a salir; lo que salió vuelve a entrar.
      const outAgain = new Map<string, number>();
      const backIn = new Map<string, number>();
      const costByKey = new Map<string, number>();
      for (const item of record.items) {
        const key = stockKey(item.productId, item.variantId);
        costByKey.set(key, item.unitCostCOP);
        const target = item.direction === 'IN' ? outAgain : backIn;
        target.set(key, (target.get(key) ?? 0) + item.quantity);
      }

      const productIds = [
        ...new Set(record.items.map((item) => item.productId)),
      ];
      const products = await tx.retailProduct.findMany({
        where: { id: { in: productIds } },
      });
      const byId = new Map(products.map((product) => [product.id, product]));

      for (const [key, quantity] of outAgain) {
        const { productId } = splitStockKey(key);
        const product = byId.get(productId);
        if (!product?.trackStock) continue;
        if (product.stock < quantity) {
          throw new BadRequestException(
            `Para anular la devolución hay que volver a sacar ${quantity} de ` +
              `"${product.name}", y solo hay ${product.stock}`,
          );
        }
      }

      const label = `Anulación de la devolución ${record.code}`;
      if (outAgain.size > 0) {
        await this.applyStockDelta(
          tx,
          ctx,
          saleId,
          outAgain,
          byId,
          -1,
          undefined,
          undefined,
          label,
        );
      }
      if (backIn.size > 0) {
        await this.applyStockDelta(
          tx,
          ctx,
          saleId,
          backIn,
          byId,
          1,
          costByKey,
          undefined,
          label,
        );
      }

      for (const item of record.items) {
        if (item.direction !== 'IN' || !item.saleItemId) continue;
        await tx.retailSaleItem.update({
          where: { id: item.saleItemId },
          data: { returnedQty: { decrement: item.quantity } },
        });
      }

      await tx.retailSaleReturn.update({
        where: { id: returnId },
        data: {
          voidedAt: new Date(),
          voidedReason: dto.reason,
          voidedBy: ctx.userId,
        },
      });

      await this.logSaleEvent(tx, ctx, saleId, {
        kind: 'RETURN_VOIDED',
        summary: `Devolución ${record.code} anulada (${formatCOP(record.returnedCOP)})`,
        note: dto.reason,
        detail: {
          returnId,
          code: record.code,
          returnedCOP: record.returnedCOP,
          replacedCOP: record.replacedCOP,
          settlement: record.settlement,
        },
      });
    }, this.txOptions);

    return this.getSale(ctx, saleId);
  }

  /**
   * Un solo pago que salda varias ventas.
   *
   * EL CASO. El cliente compró el martes y el jueves, y el sábado paga todo
   * junto con una transferencia. Antes había que registrar dos cobros sueltos: el
   * negocio veía dos movimientos donde el cliente hizo uno, y ninguno de los dos
   * recibos cuadraba con lo que él había transferido.
   *
   * SIGUE HABIENDO UN ABONO POR VENTA. Es innegociable: el saldo, la bandeja de
   * cobros y el arqueo se responden por venta, y un pago colgado de varias las
   * dejaría a todas sin saldo propio. Lo que los une es `groupId`, y es lo que
   * permite decir "esto fue un solo pago de $66.000".
   *
   * EL REPARTO. Si no se dice cuánto va a cada una, se salda en el orden en que
   * llegan hasta agotar el monto: primero la más vieja, que es como se cobra de
   * verdad. Lo que sobre del monto es un error de digitación y se rechaza — un
   * abono a cuenta de nada no es plata que el negocio pueda explicar.
   */
  async createGroupPayment(ctx: TenantContext, dto: CreateGroupPaymentDto) {
    await this.tenantHelper.assertRetailTenant(ctx.tenantId);

    if (dto.method === 'FINANCING') {
      throw new BadRequestException(
        'Un pago financiado congela comisión y giro por venta: regístralo venta por venta',
      );
    }

    const ids = dto.sales.map((row) => row.saleId);
    if (new Set(ids).size !== ids.length) {
      throw new BadRequestException('Hay una venta repetida en el pago');
    }

    const groupId = randomUUID();
    const paidAt = this.resolveSoldAt(dto.paidAt);

    await this.prisma.$transaction(async (tx) => {
      const sales = await tx.retailSale.findMany({
        where: {
          id: { in: ids },
          tenantId: ctx.tenantId,
          branchId: ctx.branchId,
        },
        include: { payments: { where: { voidedAt: null } } },
      });
      if (sales.length !== ids.length) {
        throw new BadRequestException(
          'Hay ventas que no existen en esta tienda',
        );
      }

      const byId = new Map(sales.map((sale) => [sale.id, sale]));
      // El orden lo manda quien llama: la pantalla lista de más vieja a más
      // nueva, que es el orden en que se salda una cuenta.
      const ordered = dto.sales.map((row) => ({
        row,
        sale: byId.get(row.saleId)!,
      }));

      for (const { sale } of ordered) {
        if (sale.status === 'VOIDED') {
          throw new BadRequestException(
            `${sale.code} está anulada: no se puede cobrar`,
          );
        }
      }

      const balanceOf = (sale: (typeof sales)[number]) =>
        sale.totalCOP -
        sale.payments.reduce((sum, payment) => sum + payment.amountCOP, 0);

      const totalBalance = ordered.reduce(
        (sum, { sale }) => sum + Math.max(balanceOf(sale), 0),
        0,
      );
      if (dto.amountCOP > totalBalance) {
        throw new BadRequestException(
          `El pago (${formatCOP(dto.amountCOP)}) supera lo que deben esas ` +
            `ventas (${formatCOP(totalBalance)})`,
        );
      }

      const explicit = ordered.some(({ row }) => row.amountCOP !== undefined);
      if (explicit) {
        const sum = ordered.reduce(
          (acc, { row }) => acc + (row.amountCOP ?? 0),
          0,
        );
        if (sum !== dto.amountCOP) {
          throw new BadRequestException(
            `Lo repartido (${formatCOP(sum)}) no cuadra con el pago (${formatCOP(dto.amountCOP)})`,
          );
        }
      }

      let pending = dto.amountCOP;
      const applied: {
        code: string;
        amountCOP: number;
        allocations: CheckedAllocation[];
      }[] = [];

      for (const { row, sale } of ordered) {
        const balance = Math.max(balanceOf(sale), 0);
        const amountCOP = explicit
          ? (row.amountCOP ?? 0)
          : Math.min(pending, balance);
        if (amountCOP <= 0) continue;
        if (amountCOP > balance) {
          throw new BadRequestException(
            `${sale.code} debe ${formatCOP(balance)} y se le están imputando ${formatCOP(amountCOP)}`,
          );
        }
        const allocations = await this.checkAllocations(
          tx,
          sale.id,
          amountCOP,
          row.allocations,
          sale.code,
        );

        await tx.retailSalePayment.create({
          data: {
            tenantId: ctx.tenantId,
            branchId: ctx.branchId,
            saleId: sale.id,
            amountCOP,
            method: dto.method,
            paidAt,
            settledAt: paidAt,
            note: dto.note,
            userId: ctx.userId,
            userName: ctx.name,
            cashSessionId: dto.cashSessionId,
            groupId,
            ...(allocations.length
              ? {
                  allocations: {
                    create: allocations.map((line) => ({
                      tenantId: ctx.tenantId,
                      saleItemId: line.saleItemId,
                      amountCOP: line.amountCOP,
                    })),
                  },
                }
              : {}),
          },
        });
        await this.syncSalePayment(tx, sale.id);

        pending -= amountCOP;
        applied.push({ code: sale.code, amountCOP, allocations });
      }

      const codes = applied.map((row) => row.code).join(', ');
      for (const { sale } of ordered) {
        const mine = applied.find((row) => row.code === sale.code);
        if (!mine) continue;
        await this.logSaleEvent(tx, ctx, sale.id, {
          kind: 'PAYMENT',
          summary:
            `Abono de ${formatCOP(mine.amountCOP)} (${PAYMENT_METHOD_LABEL[dto.method]}) ` +
            `dentro de un pago único de ${formatCOP(dto.amountCOP)} por ${codes}`,
          note:
            [allocationSummary(mine.allocations), dto.note]
              .filter(Boolean)
              .join(' · ') || undefined,
          detail: {
            groupId,
            amountCOP: mine.amountCOP,
            groupAmountCOP: dto.amountCOP,
            method: dto.method,
            sales: applied.map((row) => ({
              code: row.code,
              amountCOP: row.amountCOP,
            })),
            ...(mine.allocations.length
              ? { allocations: allocationDetail(mine.allocations) }
              : {}),
          },
          occurredAt: paidAt,
        });
      }
    }, this.txOptions);

    return { groupId, amountCOP: dto.amountCOP, method: dto.method };
  }

  /** Anula una venta: devuelve el stock al inventario y la saca de finanzas. */
  async voidSale(ctx: TenantContext, id: string, dto: VoidRetailSaleDto) {
    await this.tenantHelper.assertScopedRecord('retailSale', ctx, id, 'Sale');

    const sale = await this.prisma.$transaction(async (tx) => {
      // Primero la ganancia del vendedor: así los totales de abajo ya son los
      // de la venta sin ella, y lo descontado en otras vuelve a deberse.
      await releaseSaleCommissions(tx, ctx, id, (db, saleId) =>
        this.syncSalePayment(db, saleId),
      );
      const existing = await tx.retailSale.findUniqueOrThrow({
        where: { id },
        include: { items: true, deliveries: true },
      });
      if (existing.status === 'VOIDED') {
        throw new BadRequestException('La venta ya está anulada');
      }
      // Anular reingresa TODO lo que salió. Si además hubo una devolución, esa
      // mercancía ya volvió por su propio camino y se contaría dos veces. Y el
      // documento de la devolución quedaría apuntando a una venta que el
      // sistema dice que nunca existió.
      const returnsCount = await tx.retailSaleReturn.count({
        where: { saleId: id, voidedAt: null },
      });
      if (returnsCount > 0) {
        throw new BadRequestException(
          'Esta venta tiene devoluciones registradas: no se puede anular. ' +
            'Devuelve lo que falte en vez de anularla.',
        );
      }

      // Solo vuelve al inventario lo que EFECTIVAMENTE salió. En una venta con
      // entrega pendiente, lo no entregado nunca se descontó: reingresarlo aquí
      // inflaría el stock con unidades que jamás se movieron.
      //
      // Se devuelve a la misma fila de la que salió: anular la entrega de un
      // Arrurú no puede reingresar la unidad como Sandía. Por eso las entregas
      // mandan sobre la línea — el aroma real está en cada entrega, no en la
      // venta.
      const returnedQty = new Map<string, number>();
      /** Con qué costo salió cada grupo. Es con el que tiene que volver. */
      const returnedCost = new Map<string, number>();
      const itemById = new Map(existing.items.map((item) => [item.id, item]));

      if (existing.deliveries.length > 0) {
        for (const delivery of existing.deliveries) {
          const item = itemById.get(delivery.saleItemId);
          if (!item) continue;
          const key = stockKey(item.productId, delivery.variantId);
          returnedQty.set(key, (returnedQty.get(key) ?? 0) + delivery.quantity);
          returnedCost.set(key, item.unitCostCOP);
        }
      }

      // Ventas de mostrador normales: no tienen filas de entrega porque salieron
      // enteras al cobrarse.
      for (const item of existing.items) {
        const alreadyCounted = existing.deliveries
          .filter((delivery) => delivery.saleItemId === item.id)
          .reduce((sum, delivery) => sum + delivery.quantity, 0);
        const pendingReturn = item.deliveredQty - alreadyCounted;
        if (pendingReturn <= 0) continue;
        const key = stockKey(item.productId, item.variantId);
        returnedQty.set(key, (returnedQty.get(key) ?? 0) + pendingReturn);
        // El costo con el que salió, congelado en la línea al cobrar. Es con lo
        // que tiene que volver a entrar.
        returnedCost.set(key, item.unitCostCOP);
      }
      const productIds = [
        ...new Set(
          [...returnedQty.keys()].map((key) => splitStockKey(key).productId),
        ),
      ];
      const products = await tx.retailProduct.findMany({
        where: { id: { in: productIds } },
      });
      const byId = new Map(products.map((product) => [product.id, product]));

      // Vuelve A LA BODEGA DE LA QUE SALIÓ, no a la principal: si se vendió de
      // donde Nia, anular la venta tiene que dejar la unidad donde Nia. Mandarla
      // a la principal movería mercancía que nadie movió.
      const returnedLocation = new Map<string, string | null>();
      for (const item of existing.items) {
        if (!item.locationId) continue;
        returnedLocation.set(
          stockKey(item.productId, item.variantId),
          item.locationId,
        );
        // Una venta con entregas guarda el aroma en la entrega, no en la línea,
        // así que la llave que usó el reingreso puede llevar variante aunque la
        // línea no la tenga.
        for (const delivery of existing.deliveries) {
          if (delivery.saleItemId !== item.id) continue;
          returnedLocation.set(
            stockKey(item.productId, delivery.variantId),
            item.locationId,
          );
        }
      }

      // Las fechas exactas de las que salió, si la venta las guardó: en la
      // entrega cuando fue pendiente, en la línea cuando salió al cobrar.
      const exactByKey = new Map<
        string,
        Array<{ lotId: string | null; qty: number }>
      >();
      const addExact = (key: string, value: unknown) => {
        const allocations = readAllocations(value);
        if (allocations.length === 0) return;
        exactByKey.set(key, [...(exactByKey.get(key) ?? []), ...allocations]);
      };
      for (const delivery of existing.deliveries) {
        const item = existing.items.find(
          (row) => row.id === delivery.saleItemId,
        );
        if (!item) continue;
        addExact(
          stockKey(item.productId, delivery.variantId),
          delivery.lotAllocations,
        );
      }
      for (const item of existing.items) {
        const hasDeliveries = existing.deliveries.some(
          (delivery) => delivery.saleItemId === item.id,
        );
        if (hasDeliveries) continue;
        addExact(stockKey(item.productId, item.variantId), item.lotAllocations);
      }

      await this.applyStockDelta(
        tx,
        ctx,
        existing.id,
        returnedQty,
        byId,
        1,
        returnedCost,
        returnedLocation,
        undefined,
        { exactByKey },
      );

      if (existing.customerId) {
        await tx.retailCustomer.update({
          where: { id: existing.customerId },
          data: {
            totalSpentCOP: { decrement: existing.totalCOP },
            salesCount: { decrement: 1 },
          },
        });
      }

      await this.logSaleEvent(tx, ctx, id, {
        kind: 'VOIDED',
        summary: `Venta anulada por ${formatCOP(existing.totalCOP)}: la mercancía volvió al inventario`,
        note: dto.reason,
        detail: { totalCOP: existing.totalCOP, paidCOP: existing.paidCOP },
      });

      if (dto.refundMethod) {
        await tx.retailSalePayment.updateMany({
          where: {
            saleId: id,
            voidedAt: null,
            settledAt: { not: null },
            method: { not: 'FINANCING' },
          },
          data: { refundedAt: new Date(), refundMethod: dto.refundMethod },
        });
      }

      const voided = await tx.retailSale.update({
        where: { id },
        data: {
          status: 'VOIDED',
          voidedAt: new Date(),
          voidedReason: dto.reason,
          // La venta se anuló en Lynko, pero el crédito sigue vivo en el
          // financiador hasta que alguien lo reverse allá. Se marca para que la
          // bandeja lo muestre y no se dé por cerrado solo.
          ...(existing.paymentMethod === 'FINANCING'
            ? { financingStatus: 'REVERSED' as const }
            : {}),
        },
        include: {
          ...SALE_INCLUDE,
        },
      });

      // Sus comisiones dejan de ser gasto: la venta no existió.
      for (const payment of voided.payments ?? []) {
        if (payment.method === 'FINANCING') {
          await syncFinancingFeeExpense(tx, payment.id);
        }
      }

      return voided;
    }, this.txOptions);

    return this.toSaleDto(sale);
  }

  /**
   * Mueve stock y escribe kardex para cada línea de una venta.
   * `direction` = -1 al vender, +1 al anular.
   *
   * Agrupa por producto Y valor: dos líneas del mismo producto con aromas
   * distintos son dos movimientos distintos, porque descuentan de filas de
   * inventario distintas. El total del producto se mueve igual en ambos casos —
   * la fila del aroma dice cuáles unidades salieron, no cuántas hay en total.
   */
  private async applyStockDelta(
    tx: Prisma.TransactionClient,
    ctx: TenantContext,
    saleId: string,
    quantities: Map<string, number>,
    products: Map<
      string,
      {
        stock: number;
        trackStock: boolean;
        costCOP: number;
        avgCostCOP?: number | null;
      }
    >,
    direction: 1 | -1,
    /**
     * Al ANULAR: con qué costo salió cada grupo, congelado en la línea de la
     * venta. La mercancía tiene que volver valorada como salió, no al promedio
     * de hoy — si entre medias entró mercancía más barata, reintegrarla al
     * promedio actual le cambiaría el costo a posteriori y el valor del
     * inventario dejaría de cuadrar con lo que de verdad se pagó.
     */
    returnUnitCostByKey?: Map<string, number>,
    /**
     * Bodega elegida a mano para cada grupo. Vacío NO es un error: es el 95% de
     * las ventas, y significa "de donde el sistema decida" — que es de la
     * principal mientras haya. Al anular, es la bodega de la que salió.
     */
    preferredLocationByKey?: Map<string, string | null>,
    /**
     * Qué dice el kardex de este movimiento.
     *
     * Por defecto es "Venta" / "Anulación de venta", que es de donde vienen casi
     * todos. Pero anular una devolución o corregir los productos también sacan y
     * meten mercancía, y dejarlos rotulados como "Salida por venta" hace que el
     * histórico del producto afirme una venta que nunca ocurrió — que es
     * exactamente lo que confunde al cuadrar el inventario a mano.
     */
    reasonLabel?: string,
    /**
     * Fechas de vencimiento. Al VENDER: lo que el vendedor eligió por grupo
     * (sin esto, sale lo que vence antes). Al ANULAR: los lotes exactos de los
     * que salió, guardados en la línea (sin esto, se reconstruyen).
     */
    lots?: {
      picksByKey?: Map<string, LotPick[]>;
      exactByKey?: Map<string, Array<{ lotId: string | null; qty: number }>>;
      /** Salida: las fechas que se consumieron por grupo, para guardarlas. */
      takesOut?: Map<string, LotTake[]>;
    },
  ) {
    // Se acumula por producto para no pisar el `stock` con dos updates seguidos
    // que hayan leído el mismo valor de partida.
    const productDelta = new Map<string, number>();
    for (const [key, quantity] of quantities) {
      const { productId } = splitStockKey(key);
      productDelta.set(
        productId,
        (productDelta.get(productId) ?? 0) + quantity * direction,
      );
    }

    for (const [productId, delta] of productDelta) {
      const product = products.get(productId);
      if (!product?.trackStock) continue;

      // Anular una venta REINGRESA mercancía, así que mueve el promedio como
      // cualquier otra entrada — al costo con el que salió. Vender no lo mueve:
      // una salida no cambia lo que costó lo que queda.
      let avgCostCOP: number | undefined;
      if (direction === 1 && delta > 0) {
        const value = [...quantities.entries()]
          .filter((entry) => splitStockKey(entry[0]).productId === productId)
          .reduce(
            (sum, [key, qty]) =>
              sum +
              qty * (returnUnitCostByKey?.get(key) ?? costingCostCOP(product)),
            0,
          );
        avgCostCOP = weightedAverageCost({
          stockBefore: product.stock,
          avgCostBefore: costingCostCOP(product),
          quantity: delta,
          unitCostCOP: Math.round(value / delta),
        });
      }

      await tx.retailProduct.update({
        where: { id: productId },
        data: {
          stock: product.stock + delta,
          ...(avgCostCOP !== undefined ? { avgCostCOP } : {}),
        },
      });
    }

    // De qué bodega salió cada grupo, para poder estamparlo en la línea de la
    // venta: "esta se vendió de donde Nia" es literalmente el dato que se pidió.
    const locationByKey = new Map<string, string>();

    for (const [key, quantity] of quantities) {
      const { productId, variantId } = splitStockKey(key);
      const product = products.get(productId);
      if (!product?.trackStock) continue;
      const returnUnitCost =
        direction === 1 ? returnUnitCostByKey?.get(key) : undefined;

      if (variantId) {
        await tx.retailProductVariant.update({
          where: { id: variantId },
          data: { stock: { increment: quantity * direction } },
        });
      }

      // Al VENDER se elige de dónde sale: la elegida en el mostrador, o la
      // principal si alcanza, o se reparte entre las que sí tienen. Al ANULAR la
      // mercancía vuelve A LA MISMA BODEGA DE LA QUE SALIÓ —no a la principal—,
      // porque devolverla a otra parte movería stock que nunca se movió.
      const locationId = await applySignedDelta(tx, ctx, {
        productId,
        variantId,
        delta: quantity * direction,
        locationId: preferredLocationByKey?.get(key) ?? null,
        // Al anular, la unidad vuelve al lote de vencimiento del que salió: el
        // exacto si la venta lo guardó, reconstruido si es anterior al cambio.
        lots:
          direction === 1
            ? lots?.exactByKey?.has(key)
              ? { kind: 'exact', allocations: lots.exactByKey.get(key)! }
              : { kind: 'restore' }
            : lots?.picksByKey?.has(key)
              ? { kind: 'pick', picks: lots.picksByKey.get(key)! }
              : undefined,
        onLotTakes: (takes) =>
          lots?.takesOut?.set(key, [
            ...(lots.takesOut.get(key) ?? []),
            ...takes,
          ]),
      });
      if (locationId) locationByKey.set(key, locationId);

      await tx.retailStockMovement.create({
        data: {
          tenantId: ctx.tenantId,
          branchId: ctx.branchId,
          productId,
          variantId,
          type: direction === -1 ? 'SALE' : 'RETURN',
          quantity: quantity * direction,
          // El total del producto ya quedó movido arriba, así que este es el
          // valor final para todas las líneas del mismo producto.
          stockAfter: product.stock + (productDelta.get(productId) ?? 0),
          locationId,
          // Al vender sale al promedio. Al anular vuelve al costo CON EL QUE
          // SALIÓ (congelado en la línea de la venta), no al promedio de hoy:
          // si entre medias entró mercancía más barata, reintegrarlas al
          // promedio actual les cambiaría el costo a posteriori y el valor del
          // inventario dejaría de cuadrar con lo que de verdad se pagó.
          unitCostCOP: returnUnitCost ?? costingCostCOP(product),
          reason:
            reasonLabel ?? (direction === -1 ? 'Venta' : 'Anulación de venta'),
          reference: saleId,
          userId: ctx.userId,
        },
      });
    }

    return locationByKey;
  }

  /** Consecutivo legible por tenant: RS-000001. */
  private async nextSaleCode(
    tx: Prisma.TransactionClient,
    tenantId: string,
  ): Promise<string> {
    const last = await tx.retailSale.findFirst({
      where: { tenantId },
      orderBy: { code: 'desc' },
      select: { code: true },
    });
    const lastNumber = last ? Number(last.code.replace(/\D/g, '')) : 0;
    return `RS-${String(lastNumber + 1).padStart(6, '0')}`;
  }

  /**
   * Buscar una venta concreta: por su código o por el cliente.
   *
   * Son los dos caminos por los que se pregunta en el mostrador — "la venta
   * RS-23" o "lo que compró Steven"— y por eso van en el mismo campo en vez de
   * dos: quien busca no quiere elegir primero por dónde está buscando.
   *
   * El código se normaliza para que "23", "rs-23" y "RS-000023" encuentren lo
   * mismo: nadie teclea los ceros de relleno.
   */
  private searchWhere(search?: string): Prisma.RetailSaleWhereInput {
    const term = search?.trim();
    if (!term) return {};

    const digits = term.replace(/\D/g, '');
    const paddedCode = digits ? `RS-${digits.padStart(6, '0')}` : null;

    return {
      OR: [
        { code: { contains: term, mode: 'insensitive' } },
        ...(paddedCode ? [{ code: paddedCode }] : []),
        { customer: { name: { contains: term, mode: 'insensitive' } } },
        { customer: { phone: { contains: term } } },
        // El nombre del producto también: "las mantequillas de la semana pasada"
        // es una búsqueda real, y sin esto habría que recordar el código.
        { items: { some: { name: { contains: term, mode: 'insensitive' } } } },
      ],
    };
  }

  /** Mismo rango, pero por la fecha de la devolución. */
  private returnedAtRange(from?: string, to?: string) {
    if (!from && !to) return {};
    return {
      returnedAt: {
        ...(from ? { gte: new Date(from) } : {}),
        ...(to ? { lte: new Date(to) } : {}),
      },
    };
  }

  private soldAtRange(from?: string, to?: string) {
    if (!from && !to) return {};
    return {
      soldAt: {
        ...(from ? { gte: new Date(from) } : {}),
        ...(to ? { lte: new Date(to) } : {}),
      },
    };
  }

  /**
   * Valida un cobro con financiación y congela sus términos.
   *
   * Todo lo que puede salir mal se detiene acá, antes de escribir nada: sin
   * convenio no se sabe qué comisión aplicar, y una venta financiada guardada
   * sin comisión se contaría por su total —que NO es lo que el negocio recibe—
   * y mostraría una utilidad que no existe.
   */
  private async resolveFinancing(
    tx: Prisma.TransactionClient,
    ctx: TenantContext,
    params: {
      providerId?: string;
      amountCOP: number;
      at: Date;
      authCode?: string;
      paymentStatus?: RetailPaymentStatus;
    },
  ) {
    if (!params.providerId) {
      throw new BadRequestException(
        'Elige con qué financiador se hizo la venta',
      );
    }
    if (!params.authCode?.trim()) {
      // Es el único rastro de la transacción del lado del financiador. Sin él,
      // cuando el giro no llegue no hay contra qué reclamar.
      throw new BadRequestException(
        'Falta el código de autorización que dio el financiador',
      );
    }
    if (params.paymentStatus === 'PENDING') {
      // Una venta financiada NO es un fiado: el financiador ya respondió por
      // ella. Dejarla pendiente la mandaría a la bandeja de cobros y el dueño
      // iría a cobrarle a un cliente que no le debe nada.
      throw new BadRequestException(
        'Una venta financiada no puede quedar fiada: el financiador ya respondió por ella',
      );
    }

    const terms = await freezeTerms(tx, {
      tenantId: ctx.tenantId,
      branchId: ctx.branchId,
      providerId: params.providerId,
      amountCOP: params.amountCOP,
      at: params.at,
    });

    const { settlementDays, ...frozen } = terms;
    return { terms: frozen, settlementDays };
  }

  /**
   * Mismo rango, pero por la fecha en que ENTRÓ LA PLATA A LA CUENTA.
   *
   * OJO: es `settledAt`, no `paidAt`, y la diferencia importa. `paidAt` es
   * cuándo pagó el cliente; `settledAt` es cuándo el negocio tuvo la plata. En
   * efectivo y transferencia son el mismo día —y el backfill de la migración
   * los dejó iguales para todo el histórico—, pero en financiación la venta es
   * del 10 y el giro del financiador llega el 18. Contar por `paidAt` le diría
   * al dueño que tiene una plata que todavía no tiene.
   *
   * Un abono con `settledAt` en NULL no entra en ningún período: es plata
   * reconocida como venta que aún no ha llegado. Aparece en la bandeja "por
   * desembolsar", no en el ingreso.
   */
  private settledAtRange(from?: string, to?: string) {
    if (!from && !to) return { settledAt: { not: null } };
    return {
      settledAt: {
        not: null,
        ...(from ? { gte: new Date(from) } : {}),
        ...(to ? { lte: new Date(to) } : {}),
      },
    };
  }

  /**
   * Reparte los abonos del período: ingreso, costo, y qué ventas se cerraron.
   *
   * EL COSTO SIGUE AL INGRESO, PROPORCIONALMENTE. Si de una venta de 45.000 con
   * 30.000 de costo entraron 25.000, el período reconoce 25.000 de ingreso y la
   * parte del costo que le toca. Cargar el costo entero en el primer abono
   * dejaría el primer mes en pérdida y el segundo con margen del 100%: dos meses
   * mintiendo por la misma venta.
   *
   * EL REPARTO NO PIERDE NI INVENTA PESOS. Cada abono se lleva la diferencia
   * entre el costo acumulado hasta él y el del anterior, así que los redondeos
   * se compensan y la suma de todos los abonos de una venta cobrada da EXACTO su
   * costo. Prorratear cada uno por separado dejaría un peso suelto por venta.
   *
   * VENTA CERRADA = la que recibió su último abono dentro del período, y con él
   * completó el total. Lo que se cuenta una sola vez —unidades, número de
   * ventas— se cuenta ahí, en la fecha en que la orden se cierra.
   */
  private async recognizePayments(
    payments: Array<{
      id: string;
      saleId: string;
      amountCOP: number;
      method: RetailPaymentMethod;
      sale: {
        totalCOP: number;
        costCOP: number;
        shippingCOP: number;
        saleType: RetailSaleType;
        items: Array<{ quantity: number }>;
      };
    }>,
  ) {
    const emptyType = () => ({
      revenueCOP: 0,
      cogsCOP: 0,
      shippingCOP: 0,
      closedSales: 0,
      closedUnits: 0,
    });
    const result = {
      revenueCOP: 0,
      cogsCOP: 0,
      /** Flete reconocido en el período. Está dentro de `revenueCOP`. */
      shippingCOP: 0,
      closedSales: 0,
      closedUnits: 0,
      /** De lo que entró, cuánto es de ventas que siguen abiertas. */
      openPaymentsCOP: 0,
      byMethod: {} as Record<string, number>,
      byType: {
        RETAIL: emptyType(),
        WHOLESALE: emptyType(),
      },
    };
    if (payments.length === 0) return result;

    // El libro completo de cada venta tocada, no solo los abonos del período:
    // sin lo anterior no se sabe en qué punto del costo va cada uno.
    const saleIds = [...new Set(payments.map((row) => row.saleId))];
    const ledger = await this.prisma.retailSalePayment.findMany({
      where: { saleId: { in: saleIds }, voidedAt: null },
      orderBy: [{ paidAt: 'asc' }, { id: 'asc' }],
      select: { id: true, saleId: true, amountCOP: true },
    });

    const position = new Map<
      string,
      { before: number; after: number; last: boolean }
    >();
    const bySale = new Map<string, typeof ledger>();
    for (const row of ledger) {
      bySale.set(row.saleId, [...(bySale.get(row.saleId) ?? []), row]);
    }
    for (const rows of bySale.values()) {
      let running = 0;
      rows.forEach((row, index) => {
        const before = running;
        running += row.amountCOP;
        position.set(row.id, {
          before,
          after: running,
          last: index === rows.length - 1,
        });
      });
    }

    for (const payment of payments) {
      const { sale } = payment;
      const spot = position.get(payment.id);
      const total = sale.totalCOP;
      // Una venta en 0 no reparte costo: no hay contra qué prorratear.
      const costShare =
        spot && total > 0
          ? Math.round((sale.costCOP * spot.after) / total) -
            Math.round((sale.costCOP * spot.before) / total)
          : 0;
      // El flete se prorratea igual que el costo, y por la misma razón: con
      // abonos, una venta con envío se cobra en pedazos y cada pedazo trae su
      // parte de flete. Reconocerlo entero en el primer abono le quitaría todo
      // el margen a un mes para regalárselo al siguiente.
      const shippingShare =
        spot && total > 0
          ? Math.round((sale.shippingCOP * spot.after) / total) -
            Math.round((sale.shippingCOP * spot.before) / total)
          : 0;
      // Cierra si es el último abono Y alcanzó el total. Un último abono que
      // deja saldo es una venta abierta, no una cerrada.
      const closes = Boolean(spot?.last && spot.after >= total && total > 0);
      const units = closes
        ? sale.items.reduce((sum, item) => sum + item.quantity, 0)
        : 0;

      result.revenueCOP += payment.amountCOP;
      result.cogsCOP += costShare;
      result.shippingCOP += shippingShare;
      if (closes) {
        result.closedSales += 1;
        result.closedUnits += units;
      } else {
        result.openPaymentsCOP += payment.amountCOP;
      }
      // MERCANCÍA, no caja bruta. El desglose por medio vive en la pantalla de
      // VENTAS, y ahí todo habla de lo vendido: si este contara el flete que
      // viene dentro del abono, "Todos" daría más que Ingresos y sumar a mano
      // nunca cuadraría. El flete ya tiene sus dos sitios —el detalle de la
      // venta y el gasto de la guía— y no es una venta: es plata que pasa por
      // la tienda camino a la transportadora.
      result.byMethod[payment.method] =
        (result.byMethod[payment.method] ?? 0) +
        payment.amountCOP -
        shippingShare;

      const bucket = result.byType[sale.saleType];
      bucket.revenueCOP += payment.amountCOP;
      bucket.cogsCOP += costShare;
      bucket.shippingCOP += shippingShare;
      if (closes) {
        bucket.closedSales += 1;
        bucket.closedUnits += units;
      }
    }

    return result;
  }

  private toSaleDto(sale: SaleWithItems) {
    // Lo pagado por línea: lo asignado a mano manda, el resto en proporción.
    const live = sale.payments.filter((payment) => !payment.voidedAt);
    const split = splitSalePayments(toAllocationSale(sale));
    return {
      id: sale.id,
      code: sale.code,
      tenantId: sale.tenantId,
      branchId: sale.branchId,
      status: sale.status,
      saleType: sale.saleType,
      deliveryStatus: sale.deliveryStatus,
      paymentStatus: sale.paymentStatus,
      paidAt: sale.paidAt,
      deliveredAt: sale.deliveredAt,
      deliveryNote: sale.deliveryNote,
      capturedVia: sale.capturedVia,
      customerId: sale.customerId,
      customerName: sale.customer?.name ?? null,
      customerPhone: sale.customer?.phone ?? null,
      customerEmail: sale.customer?.email ?? null,
      customerDocumentId: sale.customer?.documentId ?? null,
      customerAddress: sale.customer?.address ?? null,
      customerCity: sale.customer?.city ?? null,
      // Paquete abierto en el que va, si está en alguno. Con esto la bandeja
      // muestra el vínculo en la tarjeta de la venta y no obliga a ir a buscar
      // el envío para saber si ya quedó agrupada.
      shipmentId: sale.shipments?.[0]?.shipment.id ?? null,
      shipmentCode: sale.shipments?.[0]?.shipment.code ?? null,
      shipmentStatus: sale.shipments?.[0]?.shipment.status ?? null,
      userId: sale.userId,
      cashSessionId: sale.cashSessionId,
      subtotalCOP: sale.subtotalCOP,
      discountCOP: sale.discountCOP,
      /** De `discountCOP`, cuánto es ganancia de vendedor descontada del saldo. */
      commissionDiscountCOP: sale.commissionDiscounts.reduce(
        (sum, row) => sum + row.amountCOP,
        0,
      ),
      commission: sale.commission
        ? {
            customerId: sale.commission.customerId,
            beneficiaryName: sale.commission.beneficiaryName,
            standardPct: sale.commission.standardPct,
            standardCOP: sale.commission.standardCOP,
            agreedCOP: sale.commission.agreedCOP,
            discountedCOP: sale.commission.discounts.reduce(
              (sum, row) => sum + row.amountCOP,
              0,
            ),
          }
        : null,
      // Flete del envío cargado a esta venta. Está DENTRO de `totalCOP`: es lo
      // que hace que el cobro y el ingreso incluyan lo que se cobró por mandar
      // el paquete. 0 en toda venta de mostrador.
      shippingCOP: sale.shippingCOP,
      totalCOP: sale.totalCOP,
      // Cuánto lleva abonado y cuánto falta. La bandeja de cobros los necesita
      // en cada tarjeta: con abonos, "pendiente" ya no significa "debe todo".
      paidCOP: sale.paidCOP,
      balanceCOP: Math.max(0, sale.totalCOP - sale.paidCOP),
      // Los anulados VIAJAN TAMBIÉN, marcados: son parte del histórico y la
      // pantalla los muestra tachados. Filtrarlos acá los escondería.
      payments: sale.payments.map((payment) => ({
        id: payment.id,
        amountCOP: payment.amountCOP,
        method: payment.method,
        paidAt: payment.paidAt,
        // Cuándo entró la plata de verdad. NULL en un cobro con financiación
        // que el financiador todavía no ha girado: la pantalla lo dice con
        // todas las letras en vez de dejar creer que ya está en la cuenta.
        settledAt: payment.settledAt,
        financingProviderName: payment.financingProviderName,
        financingFeeCOP: payment.financingFeeCOP,
        financingAuthCode: payment.financingAuthCode,
        note: payment.note,
        userName: payment.userName,
        voidedAt: payment.voidedAt,
        voidedReason: payment.voidedReason,
        refundedAt: payment.refundedAt,
        /** Lo que el negocio dijo que pagó (vacío = sin asignar). */
        allocations: payment.allocations.map((row) => ({
          saleItemId: row.saleItemId,
          amountCOP: row.amountCOP,
        })),
        /** Cómo quedó repartido de verdad entre las líneas (asignado + proporción). */
        appliedTo: payment.voidedAt
          ? []
          : [...(split.byPayment.get(payment.id) ?? new Map<string, number>())]
              .filter(([, amount]) => amount > 0)
              .map(([saleItemId, amountCOP]) => ({ saleItemId, amountCOP })),
      })),
      costCOP: sale.costCOP,
      // El flete no es margen: lo que se cobra por él se va en pagar la guía.
      grossProfitCOP: sale.totalCOP - sale.shippingCOP - sale.costCOP,
      paymentMethod: sale.paymentMethod,
      // Financiación: los términos CONGELADOS de esta venta, no los del
      // convenio de hoy. Si el convenio se renegoció, esta venta sigue
      // diciendo lo que costó cuando se hizo.
      financingProviderId: sale.financingProviderId,
      financingProviderName: sale.financingProviderName,
      financingFeeBps: sale.financingFeeBps,
      financingFeeCOP: sale.financingFeeCOP,
      /** Lo que el negocio recibe por esta venta, ya descontada la comisión. */
      financingNetCOP:
        sale.financingFeeCOP === null
          ? null
          : sale.totalCOP - sale.financingFeeCOP,
      financingAuthCode: sale.financingAuthCode,
      financingStatus: sale.financingStatus,
      receivedCOP: sale.receivedCOP,
      changeCOP: sale.changeCOP,
      note: sale.note,
      soldAt: sale.soldAt,
      voidedAt: sale.voidedAt,
      voidedReason: sale.voidedReason,
      items: sale.items.map((item) => ({
        id: item.id,
        productId: item.productId,
        variantId: item.variantId,
        variantLabel: item.variantLabel,
        deliveredQty: item.deliveredQty,
        /**
         * Cuántas volvieron por una devolución vigente. Viaja porque es el PISO
         * al corregir la venta: esa mercancía ya se reingresó por su propio
         * documento y bajar de ahí la contaría dos veces.
         */
        returnedQty: item.returnedQty,
        /** Lo que la tienda todavía le debe al cliente de esta línea. */
        pendingQty: Math.max(0, item.quantity - item.deliveredQty),
        /**
         * De qué valores salieron las unidades entregadas, sumadas por aroma.
         *
         * Vacío cuando la línea ya trae `variantLabel` (se eligió al vender) o
         * cuando el producto no reparte. Es lo que deja que el recibo diga
         * "11× Mantequilla Corporal · 2 Arrurú, 2 Maracuyá, 1 Vainilla…".
         */
        deliveredVariants: summarizeDeliveredVariants(sale.deliveries, item.id),
        name: item.name,
        sku: item.sku,
        quantity: item.quantity,
        unitPriceCOP: item.unitPriceCOP,
        unitCostCOP: item.unitCostCOP,
        discountCOP: item.discountCOP,
        totalCOP: item.totalCOP,
        // De qué bodega salió. NULL = venta anterior a las bodegas, o pendiente
        // que todavía no se entrega.
        locationId: item.locationId,
        locationName:
          (item as { location?: { name: string } | null }).location?.name ??
          null,
        /** Mercancía de la línea: su total con su parte del descuento de la venta. */
        netCOP: split.lines.get(item.id)?.netCOP ?? item.totalCOP,
        /** Lo pagado de esta línea (asignado + proporción). */
        paidCOP: split.lines.get(item.id)?.paidCOP ?? 0,
        /** De lo pagado, cuánto se asignó a mano. */
        allocatedCOP: split.lines.get(item.id)?.allocatedCOP ?? 0,
        balanceCOP:
          split.lines.get(item.id)?.balanceCOP ??
          (live.length ? 0 : item.totalCOP),
      })),
    };
  }

  private readonly txOptions = { timeout: 20_000 };
}

/** Ventas con al menos una línea que salió de esa bodega. Vacío = todas. */
function locationWhere(locationId?: string): Prisma.RetailSaleWhereInput {
  return locationId ? { items: { some: { locationId } } } : {};
}

/** Una asignación ya validada, con el nombre de la línea para el histórico. */
interface CheckedAllocation {
  saleItemId: string;
  amountCOP: number;
  label: string;
}

/** "kit perfume + splash (15.000), 1 × Mantequillas Mini (5.000)". */
function allocationSummary(rows: CheckedAllocation[]): string {
  return rows
    .map((row) => `${row.label} (${formatCOP(row.amountCOP)})`)
    .join(', ');
}

function allocationDetail(rows: CheckedAllocation[]) {
  return rows.map((row) => ({
    saleItemId: row.saleItemId,
    amountCOP: row.amountCOP,
    label: row.label,
  }));
}

/** La venta en la forma que pide el reparto: solo abonos vigentes, en orden. */
export function toAllocationSale(sale: {
  totalCOP: number;
  discountCOP: number;
  shippingCOP: number;
  items: Array<{ id: string; totalCOP: number }>;
  payments: Array<{
    id: string;
    amountCOP: number;
    voidedAt: Date | null;
    allocations: Array<{ saleItemId: string; amountCOP: number }>;
  }>;
}): AllocationSale {
  return {
    totalCOP: sale.totalCOP,
    discountCOP: sale.discountCOP,
    shippingCOP: sale.shippingCOP,
    items: sale.items.map((item) => ({ id: item.id, totalCOP: item.totalCOP })),
    payments: sale.payments
      .filter((payment) => !payment.voidedAt)
      .map((payment) => ({
        id: payment.id,
        amountCOP: payment.amountCOP,
        allocations: payment.allocations,
      })),
  };
}

/** Minúsculas y sin tildes, para comparar nombres como lo hace la pantalla. */
function normalizeTerm(value?: string | null): string {
  return (value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}
