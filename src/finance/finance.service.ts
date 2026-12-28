import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  CapitalMovementKind,
  ExpenseFrequency,
  PayFrequency,
  Prisma,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { COMPLETED_STATUS_VARIANTS } from '../barber/shared/appointment-status';
import { TenantContext } from '../auth/types/tenant-context.interface';
import {
  computeChain,
  differenceRows,
  type ClosingInput,
} from './cash-closing-calc';
import {
  closingInstant,
  editedInstant,
  closingsOfDay,
  movementInstant,
} from './closing-window';
import { accumulateBuckets } from './expense-buckets';
import { ExpenseRow, toExpenseDto } from './expense-dto';
import { resolveNature } from './expense-nature';
import {
  dropOwnerPaidFunding,
  syncOwnerPaidExpense,
} from './owner-paid-expense';
import { Period, PeriodQueryDto } from './dto/period-query.dto';
import { PayrollQueryDto } from './dto/payroll-query.dto';
import { CaptureOrigin } from '../common/capture-origin';
import { CreateExpenseDto, UpdateExpenseDto } from './dto/expense.dto';
import { CreatePayrollDto, UpdatePayrollDto } from './dto/payroll.dto';
import {
  CreateFinanceGoalDto,
  UpdateFinanceGoalDto,
} from './dto/finance-goal.dto';
import {
  calendarDayCO,
  calendarMonthCO,
  dayEndCO,
  dayStartCO,
  monthEndDayCO,
  monthStartDayCO,
  weekStartDayCO,
} from '../common/date.util';
import {
  PAID_SPLIT_WHERE,
  SERVICE_METHOD,
} from '../restaurant/modules/orders/service-payment';

/**
 * El restaurante guarda el medio en minúscula ('cash' | 'card' | 'transfer' |
 * 'qr'); Flujo de caja y las cuentas de cierre hablan en los medios de Finanzas.
 * El QR es una transferencia: entra a una cuenta, nunca al cajón.
 */
function restaurantCashMethod(method: string): string {
  const m = method.toUpperCase();
  if (m === 'CASH' || m === 'CARD') return m;
  return 'TRANSFER';
}

/** El QR y la transferencia van a la misma cuenta, pero se pueden ver aparte. */
const cashPart = (method: string) => ({
  method: restaurantCashMethod(method),
  methodDetail: method.toUpperCase(),
});

interface Range {
  from: Date;
  to: Date;
  label: Period;
}

export type FinanceVertical = 'restaurant' | 'barber' | 'retail' | 'unknown';
type DashboardSplit = Prisma.PaymentSplitGetPayload<{
  include: {
    items: true;
    order: { select: { waiterId: true } };
  };
}>;
/**
 * Acumulador de costo de lo vendido.
 *
 * `unknownRevenueCOP` no es un detalle: es la venta cuyo costo NO conocemos
 * (producto sin receta, cita anterior al congelado, orden vieja). Sin ese
 * número, un margen calculado sobre cobertura parcial se ve idéntico a uno
 * completo, y es exactamente así como un dashboard reporta utilidad inflada.
 */
interface CogsAccumulator {
  cogsCOP: number;
  knownRevenueCOP: number;
  unknownRevenueCOP: number;
}
type DashboardBarberAppointment = Prisma.BarberAppointmentGetPayload<{
  include: {
    service: {
      select: { id: true; name: true; priceCOP: true; costCOP: true };
    };
    _count: { select: { charges: true } };
  };
}>;
/**
 * Un pago de barbería con su cobro. Igual que en tienda, ES LA UNIDAD DE
 * INGRESO: entra el día en que se pagó. Ver `BarberCharge` en el schema.
 */
type DashboardBarberPayment = Prisma.BarberPaymentGetPayload<{
  include: {
    charge: {
      select: {
        id: true;
        concept: true;
        serviceId: true;
        appointmentId: true;
        service: { select: { name: true } };
      };
    };
  };
}>;

/**
 * Citas que cuentan como ingreso: completadas, SIN cobro registrado, que no
 * son asistencia a clase ni las cubre un plan, en el día
 * en que se PRESTÓ el servicio. Las que tienen cobro entran por sus pagos; si
 * contaran también acá, el ingreso saldría doble.
 *
 * El día es `servedAt` (el que corrige el admin) y, para las citas viejas que
 * no lo tienen, `scheduledAt`. Antes Finanzas contaba solo por `scheduledAt`
 * mientras el CRM usaba `servedAt`, y un servicio corrido de día caía en dos
 * períodos distintos según la pantalla.
 */
function barberServedWhere(
  ctx: TenantContext,
  window: Prisma.DateTimeFilter,
): Prisma.BarberAppointmentWhereInput {
  return {
    tenantId: ctx.tenantId,
    branchId: ctx.branchId,
    status: { in: COMPLETED_STATUS_VARIANTS },
    // Una asistencia a clase o una sesión cubierta por un plan/paquete no es
    // una venta: su plata entró con el cobro del plan (o entra con el cobro
    // suelto de la clase). Contarla aquí sería ingreso inventado.
    classSessionId: null,
    coveredByChargeId: null,
    OR: [{ servedAt: window }, { servedAt: null, scheduledAt: window }],
  };
}

/** Pagos de barbería que son ingreso: no anulados, de cobros no anulados. */
function barberPaymentsWhere(
  ctx: TenantContext,
  window: Prisma.DateTimeFilter,
): Prisma.BarberPaymentWhereInput {
  return {
    tenantId: ctx.tenantId,
    branchId: ctx.branchId,
    voidedAt: null,
    paidAt: window,
    charge: { voidedAt: null },
  };
}

function servedDate(appt: { servedAt: Date | null; scheduledAt: Date }) {
  return appt.servedAt ?? appt.scheduledAt;
}
/**
 * Una devolución con sus líneas: hace falta el detalle para poder sacar el costo
 * de lo que volvió y de lo que se llevó, que van en sentidos opuestos.
 */
type DashboardRetailReturn = Prisma.RetailSaleReturnGetPayload<{
  include: { items: true };
}>;

type DashboardRetailSale = Prisma.RetailSaleGetPayload<{
  include: { items: true };
}>;

/**
 * Un abono con su venta. ES LA UNIDAD DE INGRESO DE TIENDA, no la venta.
 *
 * BASE CAJA DE VERDAD. Una venta de 45.000 que se abonó 25.000 el 31 de julio y
 * 20.000 el 5 de agosto reparte su ingreso en esos dos días: son los días en que
 * la plata entró, que es lo que el dueño cuadra contra la gaveta y contra el
 * banco. Contarla entera el día en que se vendió ponía 45.000 en un día en el
 * que no entraron 45.000.
 */
type DashboardRetailPayment = Prisma.RetailSalePaymentGetPayload<{
  include: { sale: { include: { items: true } } };
}>;
/**
 * Gastos que son la MERCANCÍA misma: cuando hay costo de lo vendido, se
 * reemplazan por él. El flete de compra (INVENTORY_SHIPPING) no está aquí a
 * propósito: el costo unitario no lo incluye, así que se resta como gasto.
 */
const GOODS_PURCHASE_CATEGORIES = ['INVENTORY_PURCHASE', 'KITCHEN'];

/** Un movimiento de plata del negocio, para el flujo de caja. */
export interface CashMovement {
  at: Date;
  /** Día al que el dueño movió la venta. Solo para agrupar: el corte usa `at`. */
  businessDay?: string | null;
  direction: 'IN' | 'OUT';
  /**
   * Categoría de gasto, o SALES / SALES_REFUND / RETURN_CHARGE, o la de un
   * movimiento de capital (CAPITAL_CONTRIBUTION, LOAN_IN, PROFIT_WITHDRAWAL,
   * CAPITAL_RETURN, LOAN_REPAYMENT).
   */
  category: string;
  /**
   * De qué lado viene: operación del negocio, plata del dueño/préstamos, o la
   * diferencia de un cierre de caja (ni venta ni gasto: lo contado vs lo esperado).
   */
  origin: 'SALES' | 'EXPENSE' | 'CAPITAL' | 'RECONCILIATION';
  amountCOP: number;
  /** El medio tal como se cobró ('QR'), cuando `method` lo junta con otro. */
  methodDetail?: string;
  /** id del gasto o del movimiento de capital (para vincular aportes a gastos). */
  refId?: string;
  /** Concepto del gasto, para mostrarlo por nombre y no por fecha. */
  label?: string;
  /** Medio con que se cobró (solo cobros de tienda): CASH, TRANSFER, CARD… */
  method?: string;
  /** A qué cuenta entró o de cuál salió, si alguien lo dijo. */
  moneyAccountId?: string | null;
  /** Pagado por fuera de las cuentas del negocio: no toca ninguna. */
  outsideBusiness?: boolean;
  /** Solo diferencias de cierre: lo que ya se confirmó (sobrante aceptado). */
  confirmedCOP?: number;
  /** Cuándo se anotó (gastos y capital). `at` es la fecha que le pusieron. */
  recordedAt?: Date;
  /** Un aporte que existe para pagar gastos concretos. */
  fundsExpense?: boolean;
}

/** Cómo entra a la caja cada tipo de movimiento de capital. */
const CAPITAL_CASH: Record<
  CapitalMovementKind,
  { direction: 'IN' | 'OUT'; category: string }
> = {
  INITIAL_CONTRIBUTION: { direction: 'IN', category: 'CAPITAL_CONTRIBUTION' },
  CONTRIBUTION: { direction: 'IN', category: 'CAPITAL_CONTRIBUTION' },
  LOAN_IN: { direction: 'IN', category: 'LOAN_IN' },
  PROFIT_WITHDRAWAL: { direction: 'OUT', category: 'PROFIT_WITHDRAWAL' },
  CAPITAL_RETURN: { direction: 'OUT', category: 'CAPITAL_RETURN' },
  LOAN_REPAYMENT: { direction: 'OUT', category: 'LOAN_REPAYMENT' },
  OWNER_WITHDRAWAL: { direction: 'OUT', category: 'OWNER_WITHDRAWAL' },
  LOAN_OUT: { direction: 'OUT', category: 'LOAN_OUT' },
  LOAN_OUT_REPAYMENT: { direction: 'IN', category: 'LOAN_OUT_REPAYMENT' },
};

type RevenueBarberAppointment = Prisma.BarberAppointmentGetPayload<{
  include: { service: { select: { priceCOP: true } } };
}>;

@Injectable()
export class FinanceService {
  constructor(private readonly prisma: PrismaService) {}

  async dashboard(ctx: TenantContext, query: PeriodQueryDto) {
    const range = this.resolveRange(query);
    const vertical = await this.resolveTenantVertical(ctx);
    const includeRestaurant =
      vertical === 'restaurant' || vertical === 'unknown';
    const includeBarber = vertical === 'barber' || vertical === 'unknown';
    const includeRetail = vertical === 'retail' || vertical === 'unknown';

    const [
      splits,
      expenses,
      barberAppointments,
      barberPayments,
      retailPayments,
      retailReturns,
      serviceItems,
    ] = await Promise.all([
      includeRestaurant
        ? this.prisma.paymentSplit.findMany({
            where: {
              tenantId: ctx.tenantId,
              // Venta anulada (dueño, ya cobrada): sus pagos quedan como registro
              // pero no cuentan como ingreso.
              order: { branchId: ctx.branchId, status: { not: 'VOIDED' } },
              ...PAID_SPLIT_WHERE,
              paidAt: { gte: range.from, lte: range.to },
            },
            include: {
              items: true,
              order: { select: { waiterId: true } },
            },
          })
        : Promise.resolve([] as DashboardSplit[]),
      this.prisma.expense.aggregate({
        where: {
          tenantId: ctx.tenantId,
          branchId: ctx.branchId,
          incurredAt: { gte: range.from, lte: range.to },
        },
        _sum: { amountCOP: true },
      }),
      // Todas las citas completadas del período: el costo y el ranking de
      // servicios salen de ellas aunque el ingreso de las cobradas venga por
      // sus pagos.
      includeBarber
        ? this.prisma.barberAppointment.findMany({
            where: barberServedWhere(ctx, { gte: range.from, lte: range.to }),
            include: {
              service: {
                select: {
                  id: true,
                  name: true,
                  priceCOP: true,
                  costCOP: true,
                },
              },
              _count: { select: { charges: true } },
            },
          })
        : Promise.resolve([] as DashboardBarberAppointment[]),
      includeBarber
        ? this.prisma.barberPayment.findMany({
            where: barberPaymentsWhere(ctx, { gte: range.from, lte: range.to }),
            include: {
              charge: {
                select: {
                  id: true,
                  concept: true,
                  serviceId: true,
                  appointmentId: true,
                  service: { select: { name: true } },
                },
              },
            },
          })
        : Promise.resolve([] as DashboardBarberPayment[]),
      // TIENDA: SE PIDEN LOS ABONOS, NO LAS VENTAS. El ingreso del período es
      // la plata que entró en el período. Los anulados no cuentan y los de una
      // venta anulada tampoco: esa plata volvió.
      //
      // POR `settledAt`, NO POR `paidAt` — la misma regla que usa el resumen de
      // ventas (`retail-sales.service.ts`). Con financiación el cliente paga el
      // 10 y el financiador gira el 18: si el dashboard contara por `paidAt` y
      // la pantalla de ventas por `settledAt`, habría dos cifras distintas para
      // la misma pregunta. Lo que no ha girado tiene `settledAt` en NULL y no
      // entra en ningún período.
      includeRetail
        ? this.prisma.retailSalePayment.findMany({
            where: {
              tenantId: ctx.tenantId,
              branchId: ctx.branchId,
              voidedAt: null,
              settledAt: { gte: range.from, lte: range.to },
              sale: { status: 'COMPLETED' },
            },
            include: { sale: { include: { items: true } } },
            orderBy: { settledAt: 'asc' },
          })
        : Promise.resolve([] as DashboardRetailPayment[]),
      // Las devoluciones del período. Restan el día en que OCURREN, no el de
      // la venta: la venta del 2 de septiembre queda como fue y la devolución
      // del 5 pesa en el 5. Es lo coherente con la base caja del resto del
      // módulo — la plata sale el 5.
      includeRetail
        ? this.prisma.retailSaleReturn.findMany({
            where: {
              tenantId: ctx.tenantId,
              branchId: ctx.branchId,
              returnedAt: { gte: range.from, lte: range.to },
              // Una devolución anulada no resta: su mercancía volvió a salir y
              // su plata nunca se movió. Sigue en el histórico de la venta,
              // pero no en los números del período.
              voidedAt: null,
            },
            include: { items: true },
          })
        : Promise.resolve([] as DashboardRetailReturn[]),
      // Lo que se sirvió sin cobrar (come el dueño, una cortesía): no es
      // ingreso, pero su costo sí pesa en la utilidad.
      includeRestaurant
        ? this.prisma.paymentSplitItem.findMany({
            where: {
              split: {
                tenantId: ctx.tenantId,
                order: { branchId: ctx.branchId, status: { not: 'VOIDED' } },
                contributions: { some: { method: SERVICE_METHOD } },
                paidAt: { gte: range.from, lte: range.to },
              },
            },
            select: { qty: true, unitCostCOP: true },
          })
        : Promise.resolve([] as { qty: number; unitCostCOP: number | null }[]),
    ]);

    // El precio congelado en la cita manda sobre el del catálogo: reprecio o
    // renombrar un servicio no debe reescribir el histórico. Las citas
    // anteriores al congelado caen al precio actual, como antes.
    //
    // Barbería = citas completadas SIN cobro (como siempre) + pagos (base caja).
    const barberUnchargedRevenue = barberAppointments
      .filter((a) => a._count.charges === 0)
      .reduce((acc, a) => acc + (a.priceCOP ?? a.service?.priceCOP ?? 0), 0);
    const barberPaymentsRevenue = barberPayments.reduce(
      (acc, p) => acc + p.amountCOP,
      0,
    );
    // Lo cobrado sin cita (mensualidades, productos): no tiene costo cargado,
    // pero tampoco es venta "sin costo conocido" — su costo es cero.
    const barberStandalonePayments = barberPayments.filter(
      (p) => !p.charge.appointmentId,
    );
    const barberRevenue = barberUnchargedRevenue + barberPaymentsRevenue;

    // VENTAS NETAS. Lo devuelto resta y lo que el cliente se llevó a cambio
    // suma, así que un cambio parejo da cero y un cambio por algo más caro suma
    // la diferencia. Sin esto, los ingresos quedan inflados en cuanto empiece a
    // haber devoluciones: la venta original sigue contada entera.
    //
    // Lo que se lleva a cambio NO crea una venta nueva. Si algún día se decide
    // que sí, hay que quitar `replacedCOP` de acá o se contaría dos veces.
    const retailReturnsImpactCOP = retailReturns.reduce(
      (acc, row) => acc + (row.replacedCOP - row.returnedCOP),
      0,
    );

    // Reparte cada abono: cuánto ingreso reconoce y cuánto costo se lleva.
    const retail = await this.recognizeRetailPayments(retailPayments);

    const retailRevenue = retail.revenueCOP + retailReturnsImpactCOP;

    const revenue =
      splits.reduce((acc, s) => acc + s.totalCOP, 0) +
      barberRevenue +
      retailRevenue;

    /**
     * EL FLETE SE CRUZA CONTRA EL GASTO DE LA GUÍA.
     *
     * El ingreso ya no lleva el flete que le cobras al cliente: `revenue` es
     * mercancía vendida. Pero el costo de la guía SÍ está anotado como gasto
     * (`SALES_SHIPPING`, lo escribe el despacho). Dejando las dos cosas así, el
     * flete restaba dos veces: la utilidad de EN-000001 bajaba 35.900 aunque el
     * cliente hubiera pagado la guía completa.
     *
     * Un flete es un TRASLADO, no un margen: si lo que cobras cubre la guía, el
     * envío no debe mover la utilidad ni un peso. Por eso el gasto se reduce en
     * lo que se cobró, y lo que queda es lo que de verdad puso la tienda de su
     * bolsillo —que sí es un costo real y sigue pesando—.
     *
     * Tope en el gasto anotado: si se cobró más flete del que costó la guía, ese
     * excedente es margen del envío y se ignora acá en vez de volverse un gasto
     * negativo. Es conservador a propósito.
     */
    const expensesByCategory = await this.expenseBreakdown(
      ctx,
      range.from,
      range.to,
    );
    const shippingExpenseRow = expensesByCategory.find(
      (row) => row.category === 'SALES_SHIPPING',
    );
    const shippingOffsetCOP = Math.min(
      shippingExpenseRow?.amountCOP ?? 0,
      retail.shippingCOP,
    );
    if (shippingExpenseRow) {
      shippingExpenseRow.amountCOP -= shippingOffsetCOP;
    }

    const expensesTotal = (expenses._sum.amountCOP ?? 0) - shippingOffsetCOP;

    // ── Costo de lo vendido ────────────────────────────────────────────────
    const cogs = this.accumulateCogs(splits, barberAppointments, retail);
    cogs.knownRevenueCOP += barberStandalonePayments.reduce(
      (acc, p) => acc + p.amountCOP,
      0,
    );
    // El costo sigue al ingreso: el de lo devuelto sale del COGS y el de lo que
    // el cliente se llevó entra. Si no, una devolución bajaría el ingreso
    // dejando su costo adentro y la utilidad del período saldría hundida.
    const returnsCogsCOP = retailReturns.reduce(
      (acc, row) =>
        acc +
        row.items.reduce(
          (sum, item) =>
            sum +
            item.unitCostCOP *
              item.quantity *
              (item.direction === 'IN' ? -1 : 1),
          0,
        ),
      0,
    );
    const serviceCostCOP = serviceItems.reduce(
      (acc, item) => acc + (item.unitCostCOP ?? 0) * item.qty,
      0,
    );
    const cogsCOP = cogs.cogsCOP + returnsCogsCOP + serviceCostCOP;
    const grossProfitCOP = revenue - cogsCOP;
    const grossMarginPct =
      revenue > 0 ? Math.round((grossProfitCOP / revenue) * 1000) / 10 : 0;
    // LA MERCANCÍA NO SE RESTA DOS VECES. Las compras de inventario son gasto
    // (salió la plata) y el costo de lo vendido es esa misma mercancía cuando
    // se vende. Con COGS, manda el COGS y las compras salen de la resta; sin
    // COGS (negocio sin costos cargados) se usan las compras, que es lo único
    // que hay. Es la misma regla de `dashboardToProfitability` en el frontend:
    // antes solo la pantalla la aplicaba y este campo restaba las dos.
    //
    // EL FLETE DE COMPRA NO SE VA CON LAS COMPRAS. El costo unitario del kardex
    // es el precio de compra, SIN flete; si el COGS reemplazaba todo el grupo
    // de insumos, el flete no restaba en ninguna parte (en Bella Chic eran
    // $215.300 que no aparecían en la utilidad). Con COGS solo se reemplazan
    // las compras; el flete se resta como gasto.
    const suppliesCOP = accumulateBuckets(expensesByCategory).suppliesCOP;
    const purchasesOnlyCOP = expensesByCategory
      .filter((row) => GOODS_PURCHASE_CATEGORIES.includes(row.category))
      .reduce((acc, row) => acc + row.amountCOP, 0);
    const replacedByCogsCOP = cogsCOP > 0 ? purchasesOnlyCOP : suppliesCOP;
    const goodsCostCOP = cogsCOP > 0 ? cogsCOP : suppliesCOP;
    const netProfitCOP =
      revenue - goodsCostCOP - (expensesTotal - replacedByCogsCOP);
    const netMarginPct =
      revenue > 0 ? Math.round((netProfitCOP / revenue) * 1000) / 10 : 0;
    const coverageBase = cogs.knownRevenueCOP + cogs.unknownRevenueCOP;
    const cogsCoveragePct =
      coverageBase > 0
        ? Math.round((cogs.knownRevenueCOP / coverageBase) * 1000) / 10
        : 0;

    // `profit` y `profitMarginPct` se mantienen con su significado ANTERIOR
    // (ingreso − gastos, sin costo) para no romper a quien ya los consume. La
    // utilidad de verdad viaja en netProfitCOP.
    const profit = revenue - expensesTotal;
    const profitMarginPct =
      revenue > 0 ? Math.round((profit / revenue) * 1000) / 10 : 0;

    // "Órdenes" = tickets de restaurante + citas de barber + ventas de tienda
    // CERRADAS en el período. Una venta a medio abonar todavía no es una venta
    // cerrada, y contarla en los dos períodos en que recibió plata la duplicaría.
    // En barber cuenta cada cobro que recibió plata en el período (una vez,
    // aunque tenga varios abonos), sea de una cita o suelto, más las citas
    // completadas SIN cobro. Antes contaba las citas completadas: una reserva
    // pagada pero aún no marcada "Completada" sumaba ingreso y cero órdenes.
    const barberPaidCharges = new Set(barberPayments.map((p) => p.charge.id));
    const ordersCount =
      new Set(splits.map((s) => s.orderId)).size +
      barberAppointments.filter((a) => a._count.charges === 0).length +
      barberPaidCharges.size +
      retail.closedSales.length;
    const averageOrderValue =
      ordersCount > 0 ? Math.round(revenue / ordersCount) : 0;

    const productMap = new Map<
      string,
      { name: string; revenue: number; quantity: number }
    >();
    for (const split of splits) {
      for (const item of split.items) {
        const entry = productMap.get(item.productId) ?? {
          name: item.name,
          revenue: 0,
          quantity: 0,
        };
        entry.revenue += item.priceCOP * item.qty;
        entry.quantity += item.qty;
        productMap.set(item.productId, entry);
      }
    }
    // Servicios de barber como "productos" en el top de ingresos.
    // Manda el precio congelado en la cita, igual que en `barberRevenue`. Con el
    // del catálogo, subir un precio reescribía el histórico de este top y dejaba
    // dos cifras distintas en la misma pantalla: el ingreso total (congelado) y
    // este ranking (precio de hoy). Además un descuento quedaría invisible acá.
    for (const appt of barberAppointments) {
      if (!appt.service) continue;
      const entry = productMap.get(appt.service.id) ?? {
        name: appt.service.name,
        revenue: 0,
        quantity: 0,
      };
      entry.revenue += appt.priceCOP ?? appt.service.priceCOP;
      entry.quantity += 1;
      productMap.set(appt.service.id, entry);
    }
    // Cobros sin cita (la mensualidad): por lo que entró en el período. Sin
    // servicio se agrupan por el concepto escrito.
    const countedStandalone = new Set<string>();
    for (const payment of barberStandalonePayments) {
      const charge = payment.charge;
      const key = charge.serviceId ?? `concept:${charge.concept.toLowerCase()}`;
      const entry = productMap.get(key) ?? {
        name: charge.service?.name ?? charge.concept,
        revenue: 0,
        quantity: 0,
      };
      entry.revenue += payment.amountCOP;
      if (!countedStandalone.has(charge.id)) {
        entry.quantity += 1;
        countedStandalone.add(charge.id);
      }
      productMap.set(key, entry);
    }
    // Productos vendidos en tienda: el snapshot de la línea manda sobre el
    // catálogo. Se cuentan sobre las ventas CERRADAS en el período —no sobre los
    // abonos— porque una unidad no se vende por partes: prorratear medias
    // unidades entre dos meses no le sirve a nadie para saber qué se vende.
    for (const sale of retail.closedSales) {
      for (const item of sale.items) {
        const entry = productMap.get(item.productId) ?? {
          name: item.name,
          revenue: 0,
          quantity: 0,
        };
        entry.revenue += item.totalCOP;
        entry.quantity += item.quantity;
        productMap.set(item.productId, entry);
      }
    }
    // El ranking COMPLETO. Lo que se recorta es la respuesta, no el cálculo:
    // `productsCount` e `itemsSoldCount` salen de acá, así que la tarjeta de 10
    // y el listado completo dicen el mismo total de unidades y de productos.
    const rankedProducts = [...productMap.entries()]
      .map(([id, v]) => ({ id, ...v }))
      .sort((a, b) => b.revenue - a.revenue);
    const topProductsByRevenue = rankedProducts.slice(
      0,
      query.topProducts ?? 10,
    );
    const productsCount = rankedProducts.length;
    const itemsSoldCount = rankedProducts.reduce(
      (sum, p) => sum + p.quantity,
      0,
    );

    const waiterAgg = new Map<
      string,
      { revenue: number; orderIds: Set<string> }
    >();
    for (const split of splits) {
      const waiterId = split.order.waiterId;
      if (!waiterId) continue;
      const entry = waiterAgg.get(waiterId) ?? {
        revenue: 0,
        orderIds: new Set(),
      };
      entry.revenue += split.totalCOP;
      entry.orderIds.add(split.orderId);
      waiterAgg.set(waiterId, entry);
    }
    const waiterIds = [...waiterAgg.keys()];
    const waiters = waiterIds.length
      ? await this.prisma.user.findMany({
          where: { id: { in: waiterIds } },
          select: { id: true, name: true },
        })
      : [];
    const waiterNames = new Map(waiters.map((w) => [w.id, w.name]));
    const topWaitersByRevenue = [...waiterAgg.entries()]
      .map(([userId, v]) => ({
        userId,
        name: waiterNames.get(userId) ?? 'Unknown',
        revenue: v.revenue,
        ordersCount: v.orderIds.size,
      }))
      .sort((a, b) => b.revenue - a.revenue)
      .slice(0, 5);

    // Desglose diario (hora Colombia) — restaurante (splits) + barber (citas).
    // Alimenta el chart "Ventas diarias" y el pacing de metas.
    const dayFmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Bogota',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    const dayAgg = new Map<
      string,
      { revenue: number; orderIds: Set<string>; items: number }
    >();
    const bumpDay = (
      date: Date,
      amount: number,
      orderId: string,
      items: number,
    ) => {
      const key = dayFmt.format(date);
      const entry = dayAgg.get(key) ?? {
        revenue: 0,
        orderIds: new Set<string>(),
        items: 0,
      };
      entry.revenue += amount;
      entry.orderIds.add(orderId);
      entry.items += items;
      dayAgg.set(key, entry);
    };
    for (const split of splits) {
      const itemQty = split.items.reduce((a, i) => a + i.qty, 0);
      bumpDay(split.paidAt, split.totalCOP, split.orderId, itemQty);
    }
    // Mismo criterio que el ingreso total: manda el precio congelado en la cita.
    // Una cita cobrada suma su servicio ese día, pero su plata entra por los
    // pagos, el día en que se pagó.
    for (const appt of barberAppointments) {
      bumpDay(
        servedDate(appt),
        appt._count.charges === 0
          ? (appt.priceCOP ?? appt.service?.priceCOP ?? 0)
          : 0,
        appt.id,
        1,
      );
    }
    for (const payment of barberPayments) {
      bumpDay(
        payment.paidAt,
        payment.amountCOP,
        payment.charge.appointmentId ?? payment.charge.id,
        0,
      );
    }
    // La serie diaria es de PLATA: cada abono pesa el día en que entró. Las
    // unidades solo se cuentan el día en que la venta se cierra, para no
    // repartir mercancía entre días.
    for (const row of retail.recognized) {
      bumpDay(row.paidAt, row.amountCOP, row.saleId, row.closedUnits);
    }
    const revenueByDay = [...dayAgg.entries()]
      .map(([date, v]) => ({
        date,
        revenue: v.revenue,
        orders: v.orderIds.size,
        items: v.items,
      }))
      .sort((a, b) => a.date.localeCompare(b.date));

    // `expensesByCategory` se calcula arriba —junto al cruce del flete— porque
    // el total de gastos depende de él. El mapeo a los buckets que dibuja la
    // pantalla de rentabilidad se define AQUÍ, una sola vez, y viaja en la
    // respuesta: antes el frontend recibía un único entero y por eso el punto
    // de equilibrio salía en $0.
    return {
      revenue,
      expenses: expensesTotal,
      profit,
      profitMarginPct,
      ordersCount,
      averageOrderValue,
      topProductsByRevenue,
      /** Productos DISTINTOS vendidos en el período (el ranking sin recortar). */
      productsCount,
      /** Unidades vendidas en el período, sumando todo el ranking. */
      itemsSoldCount,
      topWaitersByRevenue,
      revenueByDay,
      // ── Costo real de lo vendido (aditivo) ──
      cogsCOP,
      grossProfitCOP,
      grossMarginPct,
      netProfitCOP,
      netMarginPct,
      cogsCoveragePct,
      uncostedRevenueCOP: cogs.unknownRevenueCOP,
      expensesByCategory,
      expenseBuckets: accumulateBuckets(expensesByCategory),
      period: range.label,
      dateFrom: range.from.toISOString(),
      dateTo: range.to.toISOString(),
    };
  }

  /**
   * Suma el costo congelado de las tres verticales y, en paralelo, cuánta venta
   * quedó sin costo conocido.
   *
   * Regla que sostiene todo el cálculo: costo `null` NO es costo cero. Una orden
   * sin receta cargada no aporta al COGS y su ingreso se marca como no costeado,
   * para que el margen resultante se pueda leer junto a su cobertura.
   */
  /**
   * Reparte los abonos de tienda: cuánto ingreso reconoce cada uno, cuánto costo
   * se lleva, y qué ventas quedaron CERRADAS dentro del período.
   *
   * EL COSTO SIGUE AL INGRESO, PROPORCIONALMENTE. Si de una venta de 45.000 con
   * 30.000 de costo entraron 25.000, el período reconoce 25.000 de ingreso y la
   * parte del costo que le corresponde. Cargar el costo entero en el primer
   * abono dejaría el primer mes en pérdida y el segundo con margen del 100%: dos
   * meses mintiendo por la misma venta.
   *
   * EL REPARTO NO PIERDE NI INVENTA PESOS. Cada abono se lleva la diferencia
   * entre el costo acumulado hasta él y el acumulado hasta el anterior, así que
   * los redondeos se compensan y la suma de todos los abonos de una venta
   * cobrada da EXACTAMENTE su costo. Prorratear cada abono por separado dejaría
   * un peso suelto por cada venta.
   *
   * VENTA CERRADA = la que recibió su último abono dentro del período. Es la
   * fecha en que la orden se cierra: lo que se cuenta una sola vez —unidades,
   * número de órdenes, top de productos— se cuenta ahí.
   */
  private async recognizeRetailPayments(payments: DashboardRetailPayment[]) {
    const empty = {
      /**
       * MERCANCÍA VENDIDA, sin el flete.
       *
       * El abono trae adentro lo que el cliente pagó por el envío, y eso entró
       * a la caja pero no se vendió: se va en pagar la guía, que además ya está
       * anotada como gasto. Contándolo como venta, el dashboard decía 1.092.900
       * donde la pantalla de Ventas decía 1.057.000 —dos respuestas a "cuánto
       * vendí" en el mismo módulo— y de paso inflaba el margen y el ticket.
       */
      revenueCOP: 0,
      /** Flete reconocido en el período. Ya está FUERA de `revenueCOP`. */
      shippingCOP: 0,
      cogsCOP: 0,
      closedSales: [] as DashboardRetailSale[],
      recognized: [] as Array<{
        paidAt: Date;
        amountCOP: number;
        saleId: string;
        closedUnits: number;
      }>,
    };
    if (payments.length === 0) return empty;

    // El libro completo de cada venta tocada, no solo los abonos del período:
    // sin lo anterior no se sabe en qué punto del costo va cada uno.
    const saleIds = [...new Set(payments.map((row) => row.saleId))];
    const ledger = await this.prisma.retailSalePayment.findMany({
      where: { saleId: { in: saleIds }, voidedAt: null },
      orderBy: [{ paidAt: 'asc' }, { id: 'asc' }],
      select: { id: true, saleId: true, amountCOP: true },
    });

    /** Acumulado antes y después de cada abono, y si es el que cierra la venta. */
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

    const result = {
      ...empty,
      closedSales: [],
      recognized: [],
    } as typeof empty;
    for (const payment of payments) {
      const sale = payment.sale;
      const spot = position.get(payment.id);
      const total = sale.totalCOP;

      // Una venta en 0 no reparte costo: no hay contra qué prorratear.
      const costShare =
        spot && total > 0
          ? Math.round((sale.costCOP * spot.after) / total) -
            Math.round((sale.costCOP * spot.before) / total)
          : 0;
      // El flete se reparte igual que el costo, y por lo mismo: una venta con
      // envío cobrada en pedazos trae su parte de flete en cada abono.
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

      const soldCOP = payment.amountCOP - shippingShare;
      result.revenueCOP += soldCOP;
      result.shippingCOP += shippingShare;
      result.cogsCOP += costShare;
      if (closes) result.closedSales.push(sale);
      result.recognized.push({
        // La serie diaria se agrupa por el día en que ENTRÓ la plata. Un abono
        // sin girar no llega hasta acá (queda fuera del rango), así que el
        // `?? paidAt` es solo defensa por si algún día entra uno.
        paidAt: payment.settledAt ?? payment.paidAt,
        // La serie diaria también va sin flete: si el total de arriba lo
        // descuenta y las barras no, la suma del gráfico no da el KPI.
        amountCOP: soldCOP,
        saleId: payment.saleId,
        closedUnits: units,
      });
    }

    return result;
  }

  private accumulateCogs(
    splits: DashboardSplit[],
    appointments: DashboardBarberAppointment[],
    retail: { revenueCOP: number; cogsCOP: number },
  ): CogsAccumulator {
    const acc: CogsAccumulator = {
      cogsCOP: 0,
      knownRevenueCOP: 0,
      unknownRevenueCOP: 0,
    };

    // Restaurante: costo por línea de pago, congelado al enviar a cocina.
    for (const split of splits) {
      for (const item of split.items) {
        const lineRevenue = item.priceCOP * item.qty;
        if (item.unitCostCOP === null) {
          acc.unknownRevenueCOP += lineRevenue;
          continue;
        }
        acc.cogsCOP += item.unitCostCOP * item.qty;
        acc.knownRevenueCOP += lineRevenue;
      }
    }

    // Barbería: costo congelado al completar la cita.
    for (const appt of appointments) {
      const apptRevenue = appt.priceCOP ?? appt.service?.priceCOP ?? 0;
      if (appt.costCOP === null) {
        acc.unknownRevenueCOP += apptRevenue;
        continue;
      }
      acc.cogsCOP += appt.costCOP;
      acc.knownRevenueCOP += apptRevenue;
    }

    // Tiendas: el costo ya venía congelado desde que existe el modelo, así que
    // esta vertical siempre tiene cobertura completa. Llega ya repartido por
    // abono —el costo sigue al ingreso— desde `recognizeRetailPayments`.
    acc.cogsCOP += retail.cogsCOP;
    acc.knownRevenueCOP += retail.revenueCOP;

    return acc;
  }

  /**
   * Saldo de caja del rango. Solo lectura sobre CashSession/CashMovement.
   *
   * Existe aquí, y no en el módulo de cash-sessions, a propósito: mover ese
   * módulo fuera de `restaurant/` toca el POS y no es crítico hoy. Este endpoint
   * únicamente lee, así que no interfiere con el arqueo.
   *
   * `hasCashTracking: false` significa que la vertical no lleva caja (barbería
   * hoy). El frontend debe mostrar "sin datos" — nunca un cero que se lee como
   * "caja vacía".
   */
  async cashBalance(ctx: TenantContext, query: PeriodQueryDto) {
    const range = this.resolveRange(query);
    const sessions = await this.prisma.cashSession.findMany({
      where: {
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        openedAt: { lte: range.to },
        OR: [{ closedAt: null }, { closedAt: { gte: range.from } }],
      },
      include: { movements: true },
      orderBy: { openedAt: 'desc' },
    });

    // El signo lo define el tipo de movimiento, igual que en CashSessionsService.
    const OUTFLOW = new Set(['REFUND', 'EXPENSE', 'WITHDRAWAL']);
    let expectedCashCOP = 0;
    let countedCashCOP = 0;
    let differenceCOP = 0;
    let openSessions = 0;
    let lastClosedAt: Date | null = null;

    for (const session of sessions) {
      if (session.status === 'OPEN') {
        openSessions += 1;
        for (const m of session.movements) {
          if (m.method !== 'cash') continue;
          expectedCashCOP += OUTFLOW.has(m.type) ? -m.amount : m.amount;
        }
      } else {
        expectedCashCOP += session.expectedAmount ?? 0;
        countedCashCOP += session.countedAmount ?? 0;
        differenceCOP += session.difference ?? 0;
        if (
          session.closedAt &&
          (!lastClosedAt || session.closedAt > lastClosedAt)
        ) {
          lastClosedAt = session.closedAt;
        }
      }
    }

    return {
      hasCashTracking: sessions.length > 0,
      openSessions,
      expectedCashCOP,
      countedCashCOP,
      differenceCOP,
      lastClosedAt: lastClosedAt ? lastClosedAt.toISOString() : null,
      period: range.label,
      dateFrom: range.from.toISOString(),
      dateTo: range.to.toISOString(),
    };
  }

  /**
   * Flujo de caja REAL: plata que entró y salió, con el saldo acumulado.
   *
   * ANTES el frontend armaba esto con dos filas sacadas del dashboard y una
   * apertura FIJA de $5.000.000 que era un valor de prueba: a clientes reales se
   * les mostraba un saldo inventado. Aquí la apertura es lo acumulado desde el
   * primer movimiento del negocio hasta el inicio del período.
   *
   * BASE CAJA, NO BASE VENTA. Cuenta el día en que la plata se movió:
   * - Tienda: cada abono por `settledAt` (lo financiado entra cuando gira la
   *   financiera), BRUTO y CON flete — eso es lo que entró. La comisión de la
   *   financiera ya está como gasto (`FINANCING_FEE`) y sale por ese lado.
   * - Devoluciones: lo que se le devolvió al cliente sale; lo que pagó de
   *   diferencia entra.
   * - Gastos: todos, incluida la compra de inventario — es plata que salió,
   *   aunque para la utilidad cuente recién cuando se vende.
   *
   * - Capital: aportes y préstamos entran; retiros y abonos a préstamos salen.
   *   Un aporte EN MERCANCÍA no pasa por la caja.
   *
   * Sin aportes registrados el saldo puede salir negativo (el dueño puso plata
   * que Lynko no sabe). Se avisa con `hasCapitalTracking: false`.
   */
  async cashflow(ctx: TenantContext, query: PeriodQueryDto) {
    const range = this.resolveRange(query);
    const vertical = await this.resolveTenantVertical(ctx);

    const [before, during, capitalCount] = await Promise.all([
      this.cashMovements(ctx, vertical, null, range.from),
      this.cashMovements(ctx, vertical, range.from, range.to),
      this.prisma.capitalMovement.count({
        where: {
          tenantId: ctx.tenantId,
          branchId: ctx.branchId,
          deletedAt: null,
        },
      }),
    ]);

    const sum = (rows: CashMovement[], direction: 'IN' | 'OUT') =>
      rows
        .filter((row) => row.direction === direction)
        .reduce((acc, row) => acc + row.amountCOP, 0);

    const openingBalanceCOP = sum(before, 'IN') - sum(before, 'OUT');
    const inflowCOP = sum(during, 'IN');
    const outflowCOP = sum(during, 'OUT');

    // Serie diaria en hora Colombia, con el saldo que iba quedando.
    // Las entradas se separan: VENTAS es ingreso; APORTES y PRÉSTAMOS no — es
    // plata que se puso (para comprar mercancía, casi siempre). Sumarlas en un
    // solo "Entradas" hacía ver los préstamos como si fueran ventas extra.
    const byDay = new Map<
      string,
      {
        inflowCOP: number;
        outflowCOP: number;
        salesCOP: number;
        financingCOP: number;
      }
    >();
    for (const row of during) {
      const key = calendarDayCO(row.at);
      const entry = byDay.get(key) ?? {
        inflowCOP: 0,
        outflowCOP: 0,
        salesCOP: 0,
        financingCOP: 0,
      };
      if (row.direction === 'IN') {
        entry.inflowCOP += row.amountCOP;
        if (row.origin === 'SALES') entry.salesCOP += row.amountCOP;
        else entry.financingCOP += row.amountCOP;
      } else entry.outflowCOP += row.amountCOP;
      byDay.set(key, entry);
    }
    const sumWhere = (pred: (r: CashMovement) => boolean) =>
      during.filter(pred).reduce((acc, r) => acc + r.amountCOP, 0);
    const salesByMethod = new Map<string, number>();
    for (const row of during) {
      if (row.origin !== 'SALES' || row.direction !== 'IN') continue;
      const key = row.method ?? 'UNKNOWN';
      salesByMethod.set(key, (salesByMethod.get(key) ?? 0) + row.amountCOP);
    }
    let running = openingBalanceCOP;
    const days = [...byDay.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, entry]) => {
        running += entry.inflowCOP - entry.outflowCOP;
        return { date, ...entry, balanceCOP: running };
      });

    const group = (direction: 'IN' | 'OUT') => {
      const map = new Map<string, number>();
      for (const row of during) {
        if (row.direction !== direction) continue;
        map.set(row.category, (map.get(row.category) ?? 0) + row.amountCOP);
      }
      return [...map.entries()]
        .map(([category, amountCOP]) => ({ category, amountCOP }))
        .sort((a, b) => b.amountCOP - a.amountCOP);
    };

    const all = [...before, ...during];
    const firstMovementAt = all.length
      ? all.reduce((min, row) => (row.at < min ? row.at : min), all[0].at)
      : null;

    return {
      period: range.label,
      dateFrom: range.from.toISOString(),
      dateTo: range.to.toISOString(),
      /** Saldo acumulado desde el primer movimiento hasta el inicio del período. */
      openingBalanceCOP,
      inflowCOP,
      outflowCOP,
      /** Ingresos: ventas cobradas (y diferencias cobradas en cambios). */
      salesInflowCOP: sumWhere(
        (r) => r.direction === 'IN' && r.origin === 'SALES',
      ),
      /** NO es ingreso: aportes, préstamos que entraron, sobrantes de un cierre. */
      financingInflowCOP: sumWhere(
        (r) => r.direction === 'IN' && r.origin !== 'SALES',
      ),
      /** Gastos del negocio y devoluciones a clientes. */
      operatingOutflowCOP: sumWhere(
        (r) => r.direction === 'OUT' && r.origin !== 'CAPITAL',
      ),
      /** Retiros del dueño y abonos a préstamos: no son gasto. */
      ownerOutflowCOP: sumWhere(
        (r) => r.direction === 'OUT' && r.origin === 'CAPITAL',
      ),
      /** Ventas cobradas por medio de pago (solo tienda lo registra). */
      salesByMethod: [...salesByMethod.entries()]
        .map(([method, amountCOP]) => ({ method, amountCOP }))
        .sort((a, b) => b.amountCOP - a.amountCOP),
      netFlowCOP: inflowCOP - outflowCOP,
      /**
       * De qué está hecha la apertura: todo lo acumulado antes del período,
       * separado igual que las tarjetas. Es lo que explica el número.
       */
      openingBreakdown: {
        salesCOP: before
          .filter((r) => r.direction === 'IN' && r.origin === 'SALES')
          .reduce((a, r) => a + r.amountCOP, 0),
        financingCOP: before
          .filter((r) => r.direction === 'IN' && r.origin !== 'SALES')
          .reduce((a, r) => a + r.amountCOP, 0),
        operatingOutCOP: before
          .filter((r) => r.direction === 'OUT' && r.origin !== 'CAPITAL')
          .reduce((a, r) => a + r.amountCOP, 0),
        ownerOutCOP: before
          .filter((r) => r.direction === 'OUT' && r.origin === 'CAPITAL')
          .reduce((a, r) => a + r.amountCOP, 0),
      },
      /** Cada aporte o préstamo que entró en el período, con su nota. */
      financingItems: during
        .filter((r) => r.direction === 'IN' && r.origin !== 'SALES')
        .sort((a, b) => a.at.getTime() - b.at.getTime())
        .map((r) => ({
          date: calendarDayCO(r.at),
          category: r.category,
          amountCOP: r.amountCOP,
          note: r.label ?? null,
          fundingSource: r.method ?? null,
        })),
      /** Cada retiro o abono del período (no son gasto). */
      ownerOutItems: during
        .filter((r) => r.direction === 'OUT' && r.origin === 'CAPITAL')
        .sort((a, b) => a.at.getTime() - b.at.getTime())
        .map((r) => ({
          date: calendarDayCO(r.at),
          category: r.category,
          amountCOP: r.amountCOP,
          note: r.label ?? null,
        })),
      closingBalanceCOP: openingBalanceCOP + inflowCOP - outflowCOP,
      inflowsByCategory: group('IN'),
      outflowsByCategory: group('OUT'),
      days,
      firstMovementAt: firstMovementAt ? firstMovementAt.toISOString() : null,
      /**
       * false = el negocio no ha registrado ningún aporte ni retiro. El saldo
       * es "lo que dejaron las ventas menos lo que se pagó", no el de la cuenta.
       */
      hasCapitalTracking: capitalCount > 0,
    };
  }

  /**
   * Cada movimiento de plata del negocio en un rango (`from` null = desde el
   * principio). Una fila por cobro, devolución liquidada, gasto o movimiento de
   * capital.
   *
   * Se piden filas y no agregados porque la serie diaria necesita la fecha de
   * cada una; el volumen es el de los abonos y gastos de una sede, que es chico.
   *
   * Pública porque la pestaña Inversión hace la cascada sobre estas mismas
   * filas: si cada una armara las suyas, la caja de las dos pantallas no
   * cuadraría.
   *
   * Cada cierre de caja agrega una fila con su diferencia: así, una vez alguien
   * cuenta la plata, el saldo que da esta suma es el real y no el calculado. Se
   * recalcula aquí y no se guarda, para que anotar un gasto olvidado la reduzca.
   */
  async cashMovements(
    ctx: TenantContext,
    vertical: FinanceVertical,
    from: Date | null,
    to: Date,
  ): Promise<CashMovement[]> {
    const rows = await this.baseCashMovements(ctx, vertical, from, to);
    const closings = await this.closingInputs(ctx);
    if (!closings.length) return rows;

    // Un cierre de la madrugada corta después del final de su día.
    const lastEnd = new Date(
      Math.max(
        ...closings.map((c) =>
          Math.max(dayEndCO(c.day).getTime(), c.closedAt?.getTime() ?? 0),
        ),
      ),
    );
    // Para los cierres hace falta todo desde el principio; si esta consulta ya
    // lo trajo, no se repite.
    const history =
      from === null && to > lastEnd
        ? rows
        : await this.baseCashMovements(
            ctx,
            vertical,
            null,
            new Date(lastEnd.getTime() + 1),
          );
    // Solo el total importa aquí: las cuentas y los traslados no lo mueven.
    const chain = computeChain(closings, history, [], []);
    const differences = differenceRows(chain, dayEndCO).filter((row) =>
      from === null ? row.at < to : row.at >= from && row.at <= to,
    );
    return [...rows, ...differences];
  }

  /** Los cierres de caja vigentes de la sede, del más viejo al más reciente. */
  async closingInputs(ctx: TenantContext): Promise<ClosingInput[]> {
    const closings = await this.prisma.cashClosing.findMany({
      where: {
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        deletedAt: null,
      },
      orderBy: { day: 'asc' },
      include: { lines: true },
    });
    return closings.map((c) => ({
      id: c.id,
      day: c.day,
      closedAt: closingInstant(c),
      kind: c.kind,
      expectedTotalCOP: c.expectedTotalCOP,
      confirmedSurplusCOP:
        c.resolution === 'SURPLUS' ? (c.resolvedCOP ?? 0) : 0,
      lines: c.lines.map((l) => ({
        accountId: l.accountId,
        countedCOP: l.countedCOP,
        expectedSnapshotCOP: l.expectedSnapshotCOP,
      })),
    }));
  }

  /** Las filas reales de plata, sin las diferencias de cierre. */
  async baseCashMovements(
    ctx: TenantContext,
    vertical: FinanceVertical,
    from: Date | null,
    to: Date,
  ): Promise<CashMovement[]> {
    const includeRestaurant =
      vertical === 'restaurant' || vertical === 'unknown';
    const includeBarber = vertical === 'barber' || vertical === 'unknown';
    const includeRetail = vertical === 'retail' || vertical === 'unknown';
    // `to` es exclusivo cuando calcula la apertura (hasta el inicio del
    // período) e inclusivo dentro del período, igual que el dashboard.
    const window = from ? { gte: from, lte: to } : { lt: to };

    const [
      splits,
      barberPayments,
      barberRefunds,
      payments,
      paymentRefunds,
      returns,
      expenses,
      capital,
    ] = await Promise.all([
      includeRestaurant
        ? this.prisma.paymentSplit.findMany({
            where: {
              tenantId: ctx.tenantId,
              // Venta anulada (dueño, ya cobrada): sus pagos quedan como registro
              // pero no cuentan como ingreso.
              order: { branchId: ctx.branchId, status: { not: 'VOIDED' } },
              // Lo servido sin cobrar no movió plata.
              ...PAID_SPLIT_WHERE,
              paidAt: window,
            },
            select: {
              paidAt: true,
              totalCOP: true,
              contributions: { select: { method: true, amount: true } },
              order: { select: { businessDay: true } },
            },
          })
        : Promise.resolve([]),
      // Una cita terminada sin cobrar NO entra: nadie ha dicho que esa plata
      // llegó, y contarla se veía como un faltante al cerrar. En Ventas y en el
      // Dashboard sigue contando como ingreso.
      includeBarber
        ? this.prisma.barberPayment.findMany({
            where: {
              tenantId: ctx.tenantId,
              branchId: ctx.branchId,
              paidAt: window,
              // Uno devuelto sí entró: sale el día en que se devolvió.
              OR: [
                { voidedAt: null, charge: { voidedAt: null } },
                { refundedAt: { not: null } },
              ],
            },
            select: { paidAt: true, amountCOP: true, method: true },
          })
        : Promise.resolve([]),
      includeBarber
        ? this.prisma.barberPayment.findMany({
            where: {
              tenantId: ctx.tenantId,
              branchId: ctx.branchId,
              refundedAt: window,
            },
            select: { refundedAt: true, amountCOP: true, refundMethod: true },
          })
        : Promise.resolve([]),
      includeRetail
        ? this.prisma.retailSalePayment.findMany({
            where: {
              tenantId: ctx.tenantId,
              branchId: ctx.branchId,
              settledAt: window,
              OR: [
                { voidedAt: null, sale: { status: { not: 'VOIDED' } } },
                { refundedAt: { not: null } },
              ],
            },
            select: { settledAt: true, amountCOP: true, method: true },
          })
        : Promise.resolve([]),
      includeRetail
        ? this.prisma.retailSalePayment.findMany({
            where: {
              tenantId: ctx.tenantId,
              branchId: ctx.branchId,
              refundedAt: window,
            },
            select: { refundedAt: true, amountCOP: true, refundMethod: true },
          })
        : Promise.resolve([]),
      includeRetail
        ? this.prisma.retailSaleReturn.findMany({
            where: {
              tenantId: ctx.tenantId,
              branchId: ctx.branchId,
              voidedAt: null,
              returnedAt: window,
              settlement: { in: ['REFUNDED', 'CHARGED'] },
            },
            select: {
              returnedAt: true,
              balanceCOP: true,
              settlement: true,
              paymentMethod: true,
            },
          })
        : Promise.resolve([]),
      this.prisma.expense.findMany({
        where: {
          tenantId: ctx.tenantId,
          branchId: ctx.branchId,
          incurredAt: window,
        },
        select: {
          id: true,
          incurredAt: true,
          amountCOP: true,
          category: true,
          concept: true,
          moneyAccountId: true,
          paidOutsideBusiness: true,
          createdAt: true,
        },
      }),
      this.prisma.capitalMovement.findMany({
        where: {
          tenantId: ctx.tenantId,
          branchId: ctx.branchId,
          deletedAt: null,
          // La mercancía con la que se arrancó es capital, pero no plata.
          inKind: false,
          occurredAt: window,
        },
        select: {
          id: true,
          occurredAt: true,
          amountCOP: true,
          kind: true,
          paidFromBusiness: true,
          fundingSource: true,
          fundingNote: true,
          note: true,
          moneyAccountId: true,
          paidOutsideBusiness: true,
          counterpartyName: true,
          createdAt: true,
          allocations: { select: { id: true }, take: 1 },
        },
      }),
    ]);

    const rows: CashMovement[] = [];
    for (const split of splits) {
      // Un cobro por cada medio con que se pagó, para que Flujo de caja diga
      // cuánto entró en efectivo y cuánto por transferencia, y cada cierre de
      // caja lo cuente en su cuenta. Si los aportes no suman lo cobrado (datos
      // viejos), queda una sola fila: el total manda sobre el desglose.
      const parts = split.contributions.filter((c) => c.amount > 0);
      const sum = parts.reduce((s, c) => s + c.amount, 0);
      const byMethod =
        parts.length > 0 && sum === split.totalCOP
          ? parts.map((c) => ({
              amountCOP: c.amount,
              ...cashPart(c.method),
            }))
          : [
              {
                amountCOP: split.totalCOP,
                ...(parts.length === 1
                  ? cashPart(parts[0].method)
                  : {
                      method: parts.length > 1 ? 'MIXED' : undefined,
                      methodDetail: undefined,
                    }),
              },
            ];
      for (const part of byMethod) {
        rows.push({
          at: split.paidAt,
          direction: 'IN',
          category: 'SALES',
          origin: 'SALES',
          amountCOP: part.amountCOP,
          method: part.method,
          methodDetail: part.methodDetail,
          businessDay: split.order?.businessDay,
        });
      }
    }
    for (const payment of barberPayments) {
      rows.push({
        at: payment.paidAt,
        direction: 'IN',
        category: 'SALES',
        origin: 'SALES',
        amountCOP: payment.amountCOP,
        method: payment.method,
      });
    }
    for (const payment of payments) {
      if (!payment.settledAt) continue;
      rows.push({
        at: payment.settledAt,
        direction: 'IN',
        category: 'SALES',
        origin: 'SALES',
        amountCOP: payment.amountCOP,
        method: payment.method,
      });
    }
    for (const refund of [...barberRefunds, ...paymentRefunds]) {
      if (!refund.refundedAt) continue;
      rows.push({
        at: refund.refundedAt,
        direction: 'OUT',
        category: 'SALES_REFUND',
        origin: 'SALES',
        amountCOP: refund.amountCOP,
        method: refund.refundMethod ?? undefined,
        label: 'Pago anulado: se devolvió la plata',
      });
    }
    for (const ret of returns) {
      const amount = Math.abs(ret.balanceCOP);
      if (amount === 0) continue;
      rows.push(
        ret.settlement === 'REFUNDED'
          ? {
              at: ret.returnedAt,
              direction: 'OUT',
              category: 'SALES_REFUND',
              origin: 'SALES',
              amountCOP: amount,
              method: ret.paymentMethod ?? undefined,
            }
          : {
              at: ret.returnedAt,
              direction: 'IN',
              category: 'RETURN_CHARGE',
              origin: 'SALES',
              amountCOP: amount,
              method: ret.paymentMethod ?? undefined,
            },
      );
    }
    for (const expense of expenses) {
      rows.push({
        at: expense.incurredAt,
        direction: 'OUT',
        category: expense.category,
        origin: 'EXPENSE',
        amountCOP: expense.amountCOP,
        refId: expense.id,
        label: expense.concept,
        moneyAccountId: expense.moneyAccountId,
        outsideBusiness: expense.paidOutsideBusiness === true,
        recordedAt: expense.createdAt,
      });
    }
    for (const movement of capital) {
      // Un abono pagado del bolsillo del dueño baja la deuda, no la caja.
      if (
        movement.kind === 'LOAN_REPAYMENT' &&
        movement.paidFromBusiness === false
      ) {
        continue;
      }
      const cash = CAPITAL_CASH[movement.kind];
      rows.push({
        at: movement.occurredAt,
        direction: cash.direction,
        category: cash.category,
        origin: 'CAPITAL',
        amountCOP: movement.amountCOP,
        refId: movement.id,
        label:
          movement.counterpartyName ??
          movement.fundingNote ??
          movement.note ??
          undefined,
        method: movement.fundingSource ?? undefined,
        moneyAccountId: movement.moneyAccountId,
        outsideBusiness: movement.paidOutsideBusiness === true,
        recordedAt: movement.createdAt,
        fundsExpense: movement.allocations.length > 0,
      });
    }
    return rows.filter((row) => row.amountCOP > 0);
  }

  /** Gasto agrupado por categoría en un rango. Espeja `expenses()`. */
  private async expenseBreakdown(ctx: TenantContext, from: Date, to: Date) {
    const rows = await this.prisma.expense.groupBy({
      by: ['category'],
      where: {
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        incurredAt: { gte: from, lte: to },
      },
      _sum: { amountCOP: true },
    });
    return rows
      .map((row) => ({
        category: row.category,
        amountCOP: row._sum.amountCOP ?? 0,
      }))
      .sort((a, b) => b.amountCOP - a.amountCOP);
  }

  async expenses(ctx: TenantContext, query: PeriodQueryDto) {
    const range = this.resolveRange(query);
    const rows = await this.prisma.expense.findMany({
      where: {
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        incurredAt: { gte: range.from, lte: range.to },
      },
      orderBy: { incurredAt: 'desc' },
    });

    const byCategory = new Map<string, number>();
    // Fijo / variable / ocasional: con esto se arma la reserva de operación y
    // se ve qué parte del gasto no depende de vender.
    const byNature = { FIXED: 0, VARIABLE: 0, OCCASIONAL: 0 };
    let total = 0;
    for (const e of rows) {
      total += e.amountCOP;
      byCategory.set(
        e.category,
        (byCategory.get(e.category) ?? 0) + e.amountCOP,
      );
      byNature[resolveNature(e.category, e.nature)] += e.amountCOP;
    }

    return {
      total,
      byCategory: [...byCategory.entries()].map(([category, amount]) => ({
        category,
        amountCOP: amount,
      })),
      byNature,
      expenses: rows.map((e) => this.toExpenseDto(e)),
      period: range.label,
      dateFrom: range.from.toISOString(),
      dateTo: range.to.toISOString(),
    };
  }

  async payroll(ctx: TenantContext, query: PayrollQueryDto) {
    const periodMonth = query.period ?? this.currentPeriodMonth();
    const rows = await this.prisma.payroll.findMany({
      where: {
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        periodMonth,
      },
      orderBy: { staffName: 'asc' },
    });

    const entries = rows.map((r) => {
      // grossCOP/netCOP se guardan POR PERÍODO de pago. Según la frecuencia,
      // multiplicamos por los ciclos de pago que caen en el mes.
      const cyclesInMonth = this.payCyclesInMonth(periodMonth, r.payFrequency);
      return {
        id: r.id,
        userId: r.userId,
        staffName: r.staffName,
        role: r.role,
        payFrequency: r.payFrequency,
        // Por período de pago
        grossCOP: r.grossCOP,
        netCOP: r.netCOP,
        bonusesCOP: r.bonusesCOP,
        deductionsCOP: r.deductionsCOP,
        // Consolidado del mes (frecuencia × ciclos)
        cyclesInMonth,
        monthlyGrossCOP: r.grossCOP * cyclesInMonth,
        monthlyNetCOP: r.netCOP * cyclesInMonth,
        paidAt: r.paidAt?.getTime() ?? null,
      };
    });

    const grossTotal = entries.reduce((a, e) => a + e.monthlyGrossCOP, 0);
    const netTotal = entries.reduce((a, e) => a + e.monthlyNetCOP, 0);

    // Límites del mes en hora Colombia (con TZ=America/Bogota el constructor local
    // arranca a medianoche Bogotá; new Date(y, m, 1) normaliza el cambio de año).
    const [pmYear, pmMonth] = periodMonth.split('-').map(Number);
    const monthStart = new Date(pmYear, pmMonth - 1, 1, 0, 0, 0, 0);
    const monthEnd = new Date(pmYear, pmMonth, 1, 0, 0, 0, 0);

    return {
      periodMonth,
      grossTotal,
      netTotal,
      entries,
      dateFrom: monthStart.toISOString(),
      dateTo: monthEnd.toISOString(),
    };
  }

  async goals(ctx: TenantContext, query: PeriodQueryDto) {
    const { periodMonth } = this.resolvePayrollMonth(query);
    const vertical = await this.resolveTenantVertical(ctx);
    let goals = await this.prisma.financeGoal.findMany({
      where: { tenantId: ctx.tenantId, branchId: ctx.branchId, periodMonth },
    });

    // LA META CONTINÚA. Si este mes no tiene meta mensual, se usa la del último
    // mes que la tuvo (aplicada a ESTE mes), marcada como heredada para que el
    // dueño la confirme o la cambie. Solo del mes actual en adelante: un mes
    // pasado sin meta se deja como fue — inventarle una meta reescribe la
    // historia.
    let inheritedFrom: string | null = null;
    const inheritedIds = new Set<string>();
    const hasMonthly = goals.some((g) => g.periodType === 'MONTHLY');
    if (!hasMonthly && periodMonth >= calendarMonthCO(new Date())) {
      const previous = await this.prisma.financeGoal.findFirst({
        where: {
          tenantId: ctx.tenantId,
          branchId: ctx.branchId,
          periodType: 'MONTHLY',
          periodMonth: { lt: periodMonth },
        },
        orderBy: { periodMonth: 'desc' },
        select: { periodMonth: true },
      });
      if (previous) {
        inheritedFrom = previous.periodMonth;
        const carried = await this.prisma.financeGoal.findMany({
          where: {
            tenantId: ctx.tenantId,
            branchId: ctx.branchId,
            periodType: 'MONTHLY',
            periodMonth: previous.periodMonth,
          },
        });
        for (const g of carried) inheritedIds.add(g.id);
        // Se recalculan sobre el rango de ESTE mes, no el del mes de origen.
        goals = [
          ...goals,
          ...carried.map((g) => ({
            ...g,
            periodMonth,
            periodStart: null,
            periodEnd: null,
          })),
        ];
      }
    }

    // Horarios del negocio → días operativos (barber). Restaurante/sin datos = todos.
    const settings =
      vertical === 'barber'
        ? await this.prisma.barberSettings
            .findUnique({
              where: { branchId: ctx.branchId },
              select: { businessHours: true },
            })
            .catch(() => null)
        : null;
    const hours =
      (settings?.businessHours as Record<string, unknown> | null) ?? null;

    const enriched = await Promise.all(
      goals.map(async (g) => {
        const { from, to } = this.goalRange(g, periodMonth);
        const revenue = await this.revenueInRange(ctx, from, to, vertical);
        const actualCOP =
          g.metric === 'revenue'
            ? revenue
            : revenue - (await this.expensesInRange(ctx, from, to));

        const { total, elapsed } = this.countOperatingDays(from, to, hours);
        const timeProgressPct =
          total > 0 ? Math.round((elapsed / total) * 1000) / 10 : 0;
        const expectedToDateCOP =
          total > 0 ? Math.round(g.targetCOP * (elapsed / total)) : 0;
        const progressPct =
          g.targetCOP > 0
            ? Math.round((actualCOP / g.targetCOP) * 1000) / 10
            : 0;
        const remainingDays = Math.max(0, total - elapsed);
        const remainingTarget = Math.max(0, g.targetCOP - actualCOP);
        const dailyRequiredCOP =
          remainingDays > 0 ? Math.round(remainingTarget / remainingDays) : 0;

        // Estado: sobrado / al día / desfasado (vs esperado a la fecha).
        let paceStatus: 'AHEAD' | 'ON_TRACK' | 'BEHIND';
        if (expectedToDateCOP <= 0) {
          paceStatus = actualCOP > 0 ? 'AHEAD' : 'ON_TRACK';
        } else if (actualCOP >= expectedToDateCOP * 1.05) {
          paceStatus = 'AHEAD';
        } else if (actualCOP >= expectedToDateCOP * 0.9) {
          paceStatus = 'ON_TRACK';
        } else {
          paceStatus = 'BEHIND';
        }

        return {
          id: g.id,
          metric: g.metric,
          targetCOP: g.targetCOP,
          periodType: g.periodType,
          periodStart: from.getTime(),
          periodEnd: to.getTime(),
          actualCOP,
          expectedToDateCOP,
          progressPct,
          timeProgressPct,
          dailyRequiredCOP,
          operatingDaysElapsed: elapsed,
          operatingDaysTotal: total,
          paceStatus,
          /** Meta tomada del último mes que la tuvo (no está guardada para este mes). */
          inheritedFrom: inheritedIds.has(g.id) ? inheritedFrom : null,
        };
      }),
    );

    return { periodMonth, inheritedFrom, goals: enriched };
  }

  /**
   * Histórico de metas: cada meta guardada de los últimos meses con lo que se
   * logró. Sin pacing (ya pasó): meta, real, % y si se cumplió.
   */
  async goalsHistory(ctx: TenantContext, months = 12) {
    const vertical = await this.resolveTenantVertical(ctx);
    const current = calendarMonthCO(new Date());
    const [cy, cm] = current.split('-').map(Number);
    const from = new Date(Date.UTC(cy, cm - 1 - (Math.min(months, 36) - 1), 1));
    const fromMonth = `${from.getUTCFullYear()}-${String(from.getUTCMonth() + 1).padStart(2, '0')}`;
    const goals = await this.prisma.financeGoal.findMany({
      where: {
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        periodMonth: { gte: fromMonth, lte: current },
      },
      orderBy: [{ periodMonth: 'desc' }, { periodStart: 'desc' }],
    });
    const rows = await Promise.all(
      goals.map(async (g) => {
        const { from: start, to: end } = this.goalRange(g, g.periodMonth);
        const revenue = await this.revenueInRange(ctx, start, end, vertical);
        const actualCOP =
          g.metric === 'revenue'
            ? revenue
            : revenue - (await this.expensesInRange(ctx, start, end));
        const progressPct =
          g.targetCOP > 0
            ? Math.round((actualCOP / g.targetCOP) * 1000) / 10
            : 0;
        return {
          id: g.id,
          periodMonth: g.periodMonth,
          periodType: g.periodType,
          metric: g.metric,
          periodStart: start.getTime(),
          periodEnd: end.getTime(),
          targetCOP: g.targetCOP,
          actualCOP,
          progressPct,
          /** El período ya terminó (se puede juzgar si se cumplió). */
          closed: end.getTime() <= Date.now(),
          achieved: actualCOP >= g.targetCOP,
        };
      }),
    );
    return { fromMonth, toMonth: current, goals: rows };
  }

  // Rango [from, to) de una meta: usa el rango explícito o deriva del mes ancla.
  private goalRange(
    g: {
      periodStart: Date | null;
      periodEnd: Date | null;
      periodMonth: string;
    },
    fallbackMonth: string,
  ): { from: Date; to: Date } {
    if (g.periodStart && g.periodEnd) {
      return { from: g.periodStart, to: g.periodEnd };
    }
    const [y, m] = (g.periodMonth || fallbackMonth).split('-').map(Number);
    return {
      from: new Date(y, m - 1, 1, 0, 0, 0, 0),
      to: new Date(y, m, 1, 0, 0, 0, 0),
    };
  }

  // Cuenta días operativos totales y transcurridos (hasta hoy) en [from, to).
  // hours = businessHours { monday: [{start,end}], ... }; lista vacía = cerrado.
  private countOperatingDays(
    from: Date,
    to: Date,
    hours: Record<string, unknown> | null,
  ): { total: number; elapsed: number } {
    const WEEK = [
      'sunday',
      'monday',
      'tuesday',
      'wednesday',
      'thursday',
      'friday',
      'saturday',
    ];
    const isOpen = (d: Date): boolean => {
      if (!hours) return true;
      const v = hours[WEEK[d.getDay()]];
      if (v === undefined) return true;
      return Array.isArray(v) ? v.length > 0 : !!v;
    };
    const now = new Date();
    let total = 0;
    let elapsed = 0;
    const cur = new Date(from.getFullYear(), from.getMonth(), from.getDate());
    while (cur < to) {
      if (isOpen(cur)) {
        total += 1;
        if (cur <= now) elapsed += 1;
      }
      cur.setDate(cur.getDate() + 1);
    }
    return { total, elapsed };
  }

  // Ingreso en un rango: splits (restaurante) + citas completadas (barber)
  // + ventas de mostrador (retail). Cada vertical aporta 0 si no aplica.
  private async revenueInRange(
    ctx: TenantContext,
    from: Date,
    to: Date,
    vertical: FinanceVertical = 'unknown',
  ): Promise<number> {
    const includeRestaurant =
      vertical === 'restaurant' || vertical === 'unknown';
    const includeBarber = vertical === 'barber' || vertical === 'unknown';
    const includeRetail = vertical === 'retail' || vertical === 'unknown';

    const [splitAgg, appts, barberPaymentsAgg, retailAgg] = await Promise.all([
      includeRestaurant
        ? this.prisma.paymentSplit.aggregate({
            where: {
              tenantId: ctx.tenantId,
              // Venta anulada (dueño, ya cobrada): sus pagos quedan como registro
              // pero no cuentan como ingreso.
              order: { branchId: ctx.branchId, status: { not: 'VOIDED' } },
              ...PAID_SPLIT_WHERE,
              paidAt: { gte: from, lt: to },
            },
            _sum: { totalCOP: true },
          })
        : Promise.resolve({ _sum: { totalCOP: 0 } }),
      // Mismo criterio que el dashboard: citas sin cobro + pagos.
      includeBarber
        ? this.prisma.barberAppointment.findMany({
            where: {
              ...barberServedWhere(ctx, { gte: from, lt: to }),
              charges: { none: {} },
            },
            include: { service: { select: { priceCOP: true } } },
          })
        : Promise.resolve([] as RevenueBarberAppointment[]),
      includeBarber
        ? this.prisma.barberPayment.aggregate({
            where: barberPaymentsWhere(ctx, { gte: from, lt: to }),
            _sum: { amountCOP: true },
          })
        : Promise.resolve({ _sum: { amountCOP: 0 } }),
      includeRetail
        ? this.prisma.retailSale.aggregate({
            where: {
              tenantId: ctx.tenantId,
              branchId: ctx.branchId,
              status: 'COMPLETED',
              soldAt: { gte: from, lt: to },
            },
            // El flete sale del total, igual que en el dashboard: si el período
            // anterior lo contara y el actual no, el "vs período anterior"
            // mostraría una caída que nunca ocurrió.
            _sum: { totalCOP: true, shippingCOP: true },
          })
        : Promise.resolve({ _sum: { totalCOP: 0, shippingCOP: 0 } }),
    ]);
    // Mismo criterio que el dashboard: manda el precio congelado en la cita.
    const barber =
      appts.reduce((a, x) => a + (x.priceCOP ?? x.service?.priceCOP ?? 0), 0) +
      (barberPaymentsAgg._sum.amountCOP ?? 0);
    return (
      (splitAgg._sum.totalCOP ?? 0) +
      barber +
      ((retailAgg._sum.totalCOP ?? 0) - (retailAgg._sum.shippingCOP ?? 0))
    );
  }

  private async expensesInRange(
    ctx: TenantContext,
    from: Date,
    to: Date,
  ): Promise<number> {
    const agg = await this.prisma.expense.aggregate({
      where: {
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        incurredAt: { gte: from, lt: to },
      },
      _sum: { amountCOP: true },
    });
    return agg._sum.amountCOP ?? 0;
  }

  /** La vertical del negocio, para quien arma cálculos sobre `cashMovements`. */
  tenantVertical(ctx: TenantContext): Promise<FinanceVertical> {
    return this.resolveTenantVertical(ctx);
  }

  private async resolveTenantVertical(
    ctx: TenantContext,
  ): Promise<FinanceVertical> {
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: ctx.tenantId },
      select: { vertical: { select: { code: true } } },
    });
    const code = tenant?.vertical?.code;
    if (code === 'restaurant' || code === 'barber' || code === 'retail') {
      return code;
    }
    return 'unknown';
  }

  // Resuelve periodType + rango al crear/editar una meta.
  private resolveGoalPeriod(dto: CreateFinanceGoalDto): {
    periodType: string;
    periodStart: Date;
    periodEnd: Date;
  } {
    const periodType = dto.periodType ?? 'MONTHLY';
    if (dto.periodStart && dto.periodEnd) {
      return {
        periodType,
        periodStart: new Date(dto.periodStart),
        periodEnd: new Date(dto.periodEnd),
      };
    }
    const [y, m] = dto.periodMonth.split('-').map(Number);
    return {
      periodType,
      periodStart: new Date(y, m - 1, 1, 0, 0, 0, 0),
      periodEnd: new Date(y, m, 1, 0, 0, 0, 0),
    };
  }

  // ─── Gastos (write) ──────────────────────────────────────────────────────

  /**
   * @param origin Solo lo pasa el agente. No va en el DTO a propósito: por HTTP
   * nadie puede declarar que un gasto entró por otro canal.
   */
  async createExpense(
    ctx: TenantContext,
    dto: CreateExpenseDto,
    origin?: CaptureOrigin,
  ) {
    const day = new Date(dto.incurredAt);
    const expense = await this.prisma.expense.create({
      data: {
        capturedVia: origin?.channel,
        agentProposalId: origin?.proposalId,
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        category: dto.category,
        concept: dto.concept,
        amountCOP: dto.amountCOP,
        incurredAt: movementInstant(day, {
          closings: await closingsOfDay(this.prisma, ctx, day),
          beforeClosing: dto.beforeClosing,
          now: new Date(),
        }),
        frequency: dto.frequency ?? ExpenseFrequency.ONE_TIME,
        isRecurring: dto.isRecurring ?? false,
        dueDate: dto.dueDate ? new Date(dto.dueDate) : null,
        note: dto.note ?? null,
        nature: dto.nature ?? null,
        discountCOP: dto.discountCOP || null,
        ...(await this.expenseAccountData(ctx, dto)),
      },
    });
    // La pantalla registra ella misma el aporte del dueño; el agente no.
    if (origin && dto.paidOutsideBusiness) {
      await this.prisma.$transaction((tx) =>
        syncOwnerPaidExpense(tx, expense.id, {
          wasOutside: false,
          userId: ctx.userId,
        }),
      );
    }
    return this.toExpenseDto(expense);
  }

  async updateExpense(ctx: TenantContext, id: string, dto: UpdateExpenseDto) {
    await this.assertExpense(ctx, id);
    const accountData = await this.expenseAccountData(ctx, dto);
    let incurredAt: Date | undefined;
    if (dto.incurredAt !== undefined) {
      const day = new Date(dto.incurredAt);
      const current = await this.prisma.expense.findUniqueOrThrow({
        where: { id },
        select: { incurredAt: true },
      });
      incurredAt = editedInstant(day, current.incurredAt, {
        closings: await closingsOfDay(this.prisma, ctx, day),
        beforeClosing: dto.beforeClosing,
        now: new Date(),
      });
    }
    const expense = await this.prisma.$transaction(async (tx) => {
      const before = await tx.expense.findUniqueOrThrow({
        where: { id },
        select: { paidOutsideBusiness: true },
      });
      const updated = await tx.expense.update({
        where: { id },
        data: {
          category: dto.category,
          concept: dto.concept,
          amountCOP: dto.amountCOP,
          incurredAt,
          frequency: dto.frequency,
          isRecurring: dto.isRecurring,
          dueDate:
            dto.dueDate !== undefined
              ? dto.dueDate
                ? new Date(dto.dueDate)
                : null
              : undefined,
          note: dto.note,
          nature: dto.nature,
          discountCOP:
            dto.discountCOP !== undefined ? dto.discountCOP || null : undefined,
          ...accountData,
        },
      });
      // Si lo pagó el dueño, su aporte sigue al gasto (valor, fecha y origen).
      await syncOwnerPaidExpense(tx, id, {
        wasOutside: before.paidOutsideBusiness === true,
        userId: ctx.userId,
      });
      return updated;
    });
    return this.toExpenseDto(expense);
  }

  /** De dónde salió el gasto. Decir una cuenta y "por fuera" a la vez no aplica. */
  private async expenseAccountData(
    ctx: TenantContext,
    dto: { moneyAccountId?: string | null; paidOutsideBusiness?: boolean },
  ) {
    if (dto.paidOutsideBusiness) {
      return { moneyAccountId: null, paidOutsideBusiness: true };
    }
    if (dto.moneyAccountId === undefined) return {};
    if (dto.moneyAccountId) {
      const account = await this.prisma.moneyAccount.findFirst({
        where: {
          id: dto.moneyAccountId,
          tenantId: ctx.tenantId,
          branchId: ctx.branchId,
        },
        select: { id: true },
      });
      if (!account) throw new BadRequestException('Esa cuenta no existe');
    }
    return { moneyAccountId: dto.moneyAccountId, paidOutsideBusiness: null };
  }

  async removeExpense(ctx: TenantContext, id: string) {
    await this.assertExpense(ctx, id);
    await this.prisma.$transaction(async (tx) => {
      await dropOwnerPaidFunding(tx, id);
      await tx.expense.delete({ where: { id } });
    });
    return { ok: true };
  }

  // ─── Nómina (write) ──────────────────────────────────────────────────────

  async createPayroll(ctx: TenantContext, dto: CreatePayrollDto) {
    try {
      const row = await this.prisma.payroll.create({
        data: {
          tenantId: ctx.tenantId,
          branchId: ctx.branchId,
          userId: dto.userId ?? null,
          staffName: dto.staffName,
          role: dto.role,
          periodMonth: dto.periodMonth,
          payFrequency: dto.payFrequency ?? PayFrequency.MONTHLY,
          grossCOP: dto.grossCOP,
          netCOP: dto.netCOP,
          bonusesCOP: dto.bonusesCOP ?? 0,
          deductionsCOP: dto.deductionsCOP ?? 0,
          paidAt: dto.paidAt ? new Date(dto.paidAt) : null,
        },
      });
      return this.toPayrollDto(row);
    } catch (err) {
      throw this.mapUniqueViolation(
        err,
        'A payroll entry already exists for this staff and period',
      );
    }
  }

  async updatePayroll(ctx: TenantContext, id: string, dto: UpdatePayrollDto) {
    await this.assertPayroll(ctx, id);
    try {
      const row = await this.prisma.payroll.update({
        where: { id },
        data: {
          userId: dto.userId,
          staffName: dto.staffName,
          role: dto.role,
          periodMonth: dto.periodMonth,
          payFrequency: dto.payFrequency,
          grossCOP: dto.grossCOP,
          netCOP: dto.netCOP,
          bonusesCOP: dto.bonusesCOP,
          deductionsCOP: dto.deductionsCOP,
          paidAt:
            dto.paidAt === undefined
              ? undefined
              : dto.paidAt === null
                ? null
                : new Date(dto.paidAt),
        },
      });
      return this.toPayrollDto(row);
    } catch (err) {
      throw this.mapUniqueViolation(
        err,
        'A payroll entry already exists for this staff and period',
      );
    }
  }

  async removePayroll(ctx: TenantContext, id: string) {
    await this.assertPayroll(ctx, id);
    await this.prisma.payroll.delete({ where: { id } });
    return { ok: true };
  }

  // ─── Metas (write) ───────────────────────────────────────────────────────

  async createGoal(ctx: TenantContext, dto: CreateFinanceGoalDto) {
    try {
      const { periodType, periodStart, periodEnd } =
        this.resolveGoalPeriod(dto);
      const goal = await this.prisma.financeGoal.create({
        data: {
          tenantId: ctx.tenantId,
          branchId: ctx.branchId,
          periodMonth: dto.periodMonth,
          metric: dto.metric,
          targetCOP: dto.targetCOP,
          periodType,
          periodStart,
          periodEnd,
        },
      });
      return this.toGoalDto(goal);
    } catch (err) {
      throw this.mapUniqueViolation(
        err,
        'A goal already exists for this metric and period',
      );
    }
  }

  async updateGoal(ctx: TenantContext, id: string, dto: UpdateFinanceGoalDto) {
    await this.assertGoal(ctx, id);
    try {
      const period =
        dto.periodMonth !== undefined
          ? this.resolveGoalPeriod(dto as CreateFinanceGoalDto)
          : null;
      const goal = await this.prisma.financeGoal.update({
        where: { id },
        data: {
          periodMonth: dto.periodMonth,
          metric: dto.metric,
          targetCOP: dto.targetCOP,
          ...(period
            ? {
                periodType: period.periodType,
                periodStart: period.periodStart,
                periodEnd: period.periodEnd,
              }
            : {}),
        },
      });
      return this.toGoalDto(goal);
    } catch (err) {
      throw this.mapUniqueViolation(
        err,
        'A goal already exists for this metric and period',
      );
    }
  }

  async removeGoal(ctx: TenantContext, id: string) {
    await this.assertGoal(ctx, id);
    await this.prisma.financeGoal.delete({ where: { id } });
    return { ok: true };
  }

  // ─── Helpers de escritura ────────────────────────────────────────────────

  private async assertExpense(ctx: TenantContext, id: string) {
    const row = await this.prisma.expense.findFirst({
      where: { id, tenantId: ctx.tenantId, branchId: ctx.branchId },
      select: { id: true },
    });
    if (!row) throw new NotFoundException(`Expense ${id} not found`);
  }

  private async assertPayroll(ctx: TenantContext, id: string) {
    const row = await this.prisma.payroll.findFirst({
      where: { id, tenantId: ctx.tenantId, branchId: ctx.branchId },
      select: { id: true },
    });
    if (!row) throw new NotFoundException(`Payroll ${id} not found`);
  }

  private async assertGoal(ctx: TenantContext, id: string) {
    const row = await this.prisma.financeGoal.findFirst({
      where: { id, tenantId: ctx.tenantId, branchId: ctx.branchId },
      select: { id: true },
    });
    if (!row) throw new NotFoundException(`Goal ${id} not found`);
  }

  private mapUniqueViolation(err: unknown, message: string) {
    if (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === 'P2002'
    ) {
      return new ConflictException(message);
    }
    return err;
  }

  private toExpenseDto(e: ExpenseRow) {
    return toExpenseDto(e);
  }

  private toPayrollDto(r: {
    id: string;
    userId: string | null;
    staffName: string;
    role: string;
    periodMonth: string;
    payFrequency: PayFrequency;
    grossCOP: number;
    netCOP: number;
    bonusesCOP: number;
    deductionsCOP: number;
    paidAt: Date | null;
  }) {
    const cyclesInMonth = this.payCyclesInMonth(r.periodMonth, r.payFrequency);
    return {
      id: r.id,
      userId: r.userId,
      staffName: r.staffName,
      role: r.role,
      periodMonth: r.periodMonth,
      payFrequency: r.payFrequency,
      grossCOP: r.grossCOP,
      netCOP: r.netCOP,
      bonusesCOP: r.bonusesCOP,
      deductionsCOP: r.deductionsCOP,
      cyclesInMonth,
      monthlyGrossCOP: r.grossCOP * cyclesInMonth,
      monthlyNetCOP: r.netCOP * cyclesInMonth,
      paidAt: r.paidAt?.getTime() ?? null,
    };
  }

  private toGoalDto(g: {
    id: string;
    periodMonth: string;
    metric: string;
    targetCOP: number;
    periodType: string;
    periodStart: Date | null;
    periodEnd: Date | null;
  }) {
    return {
      id: g.id,
      periodMonth: g.periodMonth,
      metric: g.metric,
      targetCOP: g.targetCOP,
      periodType: g.periodType,
      periodStart: g.periodStart ? g.periodStart.getTime() : null,
      periodEnd: g.periodEnd ? g.periodEnd.getTime() : null,
    };
  }

  private resolveRange(query: PeriodQueryDto): Range {
    const period = query.period ?? 'today';
    const now = new Date();

    if (period === 'custom') {
      if (!query.dateFrom || !query.dateTo) {
        throw new UnprocessableEntityException(
          'dateFrom and dateTo required when period=custom',
        );
      }
      return {
        from: new Date(query.dateFrom),
        to: new Date(query.dateTo),
        label: 'custom',
      };
    }

    // Los bordes se derivan del CALENDARIO colombiano, no del reloj del proceso:
    // main.ts respeta el TZ del host, así que un contenedor en UTC corría todos
    // los rangos cinco horas.
    const today = calendarDayCO(now);
    let fromDay = today;
    let toDay = today;

    if (period === 'week') {
      fromDay = weekStartDayCO(now);
    } else if (period === 'month') {
      fromDay = monthStartDayCO(now);
      toDay = monthEndDayCO(now);
    }

    return { from: dayStartCO(fromDay), to: dayEndCO(toDay), label: period };
  }

  /**
   * El dashboard con la venta del período anterior, para el "% vs período
   * anterior". Se compara el MISMO TRAMO transcurrido: el 1–8 de diciembre a
   * las 9 a. m. contra el 1–8 de noviembre a la misma hora, no contra el mes
   * completo (eso haría ver toda mitad de mes como una caída). Sale de la misma
   * función `dashboard`, así que "ventas" significa lo mismo en las dos cifras.
   * Solo la usa el endpoint: los cálculos internos no pagan la segunda consulta.
   */
  async dashboardWithComparison(ctx: TenantContext, query: PeriodQueryDto) {
    const previous = this.previousRange(query);
    const [current, before] = await Promise.all([
      this.dashboard(ctx, query),
      previous
        ? this.dashboard(ctx, {
            period: 'custom',
            dateFrom: previous.from.getTime(),
            dateTo: previous.to.getTime(),
            topProducts: 1,
          } as PeriodQueryDto)
        : null,
    ]);
    return {
      ...current,
      /** null = no hay período anterior comparable (el tramo aún no empieza). */
      previousRevenue: before ? before.revenue : null,
      previousDateFrom: previous?.from.toISOString() ?? null,
      previousDateTo: previous?.to.toISOString() ?? null,
    };
  }

  private previousRange(
    query: PeriodQueryDto,
  ): { from: Date; to: Date } | null {
    const range = this.resolveRange(query);
    const end = Math.min(range.to.getTime(), Date.now());
    const elapsed = end - range.from.getTime();
    if (elapsed <= 0) return null;

    let from: Date;
    if (range.label === 'month') {
      // Inicio del mes anterior en Colombia (el mes anterior puede ser más corto).
      from = dayStartCO(monthStartDayCO(new Date(range.from.getTime() - 1)));
    } else if (range.label === 'week') {
      from = new Date(range.from.getTime() - 7 * 86_400_000);
    } else if (range.label === 'today') {
      from = new Date(range.from.getTime() - 86_400_000);
    } else {
      from = new Date(
        range.from.getTime() - (range.to.getTime() - range.from.getTime() + 1),
      );
    }
    // Nunca se monta sobre el período actual.
    const to = new Date(
      Math.min(from.getTime() + elapsed, range.from.getTime() - 1),
    );
    return { from, to };
  }

  private resolvePayrollMonth(query: PeriodQueryDto) {
    const range = this.resolveRange(query);
    const periodMonth = calendarMonthCO(range.from);
    return { periodMonth, range };
  }

  private currentPeriodMonth(): string {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  }

  /**
   * Ciclos de pago que caen dentro del mes según la frecuencia.
   * - MONTHLY: 1
   * - BIWEEKLY (quincenal): 2
   * - WEEKLY: cuenta los viernes (día de pago) del mes → 4 o 5
   */
  private payCyclesInMonth(periodMonth: string, freq: PayFrequency): number {
    if (freq === PayFrequency.MONTHLY) return 1;
    if (freq === PayFrequency.BIWEEKLY) return 2;

    const [year, month] = periodMonth.split('-').map(Number);
    const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
    let fridays = 0;
    for (let d = 1; d <= daysInMonth; d++) {
      if (new Date(Date.UTC(year, month - 1, d)).getUTCDay() === 5) fridays++;
    }
    return fridays;
  }
}
