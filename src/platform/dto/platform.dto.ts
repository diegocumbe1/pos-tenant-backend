import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  Allow,
  IsBoolean,
  IsDateString,
  IsIn,
  IsInt,
  IsISO8601,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  Matches,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

const PLANS = ['BASIC', 'PRO', 'PREMIUM'] as const;
const TENANT_STATUSES = ['ACTIVE', 'SUSPENDED', 'INACTIVE'] as const;
const BILLING_CYCLES = ['monthly', 'yearly'] as const;
const USER_STATUSES = ['ACTIVE', 'DISABLED'] as const;
const PERIODS = ['today', 'week', 'month', 'custom'] as const;

export class UpdatePricingConfigDto {
  @ApiPropertyOptional({ example: 4100, description: 'COP por 1 USD' })
  @ValidateIf((dto) => dto.usdToCopRate === undefined)
  @IsInt()
  @Min(1)
  rate?: number;

  @ApiPropertyOptional({
    example: 4100,
    description: 'Alias compatible: COP por 1 USD',
  })
  @ValidateIf((dto) => dto.rate === undefined)
  @IsInt()
  @Min(1)
  usdToCopRate?: number;

  @ApiPropertyOptional({
    description: 'Desde cuándo rige la tasa. Por defecto, ya mismo.',
  })
  @IsOptional()
  @IsISO8601()
  effectiveFrom?: string;

  @ApiPropertyOptional({
    description: 'Motivo del cambio (queda en histórico)',
  })
  @IsOptional()
  @IsString()
  note?: string;
}

const VERTICALS = ['restaurant', 'barber', 'retail'] as const;

export class CreatePlanPriceDto {
  @ApiProperty({ enum: VERTICALS })
  @IsIn(VERTICALS)
  verticalCode!: string;

  @ApiProperty({ enum: PLANS })
  @IsIn(PLANS)
  planCode!: string;

  @ApiProperty({ example: 33, description: 'Precio de lista mensual en USD' })
  @IsInt()
  @Min(0)
  priceUSD!: number;

  @ApiPropertyOptional({
    description: 'Desde cuándo rige el precio. Por defecto, ya mismo.',
  })
  @IsOptional()
  @IsISO8601()
  effectiveFrom?: string;

  @ApiPropertyOptional({
    description: 'Motivo del cambio (queda en histórico)',
  })
  @IsOptional()
  @IsString()
  note?: string;
}

export class PlanPriceHistoryQueryDto {
  @ApiPropertyOptional({ enum: VERTICALS })
  @IsOptional()
  @IsIn(VERTICALS)
  verticalCode?: string;

  @ApiPropertyOptional({ enum: PLANS })
  @IsOptional()
  @IsIn(PLANS)
  planCode?: string;
}

const TERMS = [3, 6, 12] as const;

export class CreateTermDiscountDto {
  @ApiPropertyOptional({
    enum: VERTICALS,
    description: 'Vacío = la política aplica a todas las verticales',
  })
  @IsOptional()
  @IsIn(VERTICALS)
  verticalCode?: string;

  @ApiPropertyOptional({
    enum: PLANS,
    description: 'Vacío = la política aplica a todos los planes',
  })
  @IsOptional()
  @IsIn(PLANS)
  planCode?: string;

  @ApiProperty({ enum: TERMS, description: 'Meses que paga por adelantado' })
  @IsIn(TERMS)
  termMonths!: (typeof TERMS)[number];

  @ApiProperty({
    example: 1700,
    description: 'Descuento en puntos básicos (1700 = 17%). Máximo 3000.',
  })
  @IsInt()
  @Min(0)
  discountBps!: number;

  @ApiPropertyOptional({
    description: 'Desde cuándo rige el descuento. Por defecto, ya mismo.',
  })
  @IsOptional()
  @IsISO8601()
  effectiveFrom?: string;

  @ApiPropertyOptional({
    description: 'Motivo del cambio (queda en histórico)',
  })
  @IsOptional()
  @IsString()
  note?: string;
}

export class CreateBundleDiscountDto {
  @ApiProperty({
    example: 3000,
    description:
      'Descuento por cada vertical adicional del combo, en puntos básicos (3000 = 30%). Máximo 5000.',
  })
  @IsInt()
  @Min(0)
  additionalBps!: number;

  @ApiPropertyOptional({
    description: 'Desde cuándo rige. Por defecto, ya mismo.',
  })
  @IsOptional()
  @IsISO8601()
  effectiveFrom?: string;

  @ApiPropertyOptional({
    description: 'Motivo del cambio (queda en histórico)',
  })
  @IsOptional()
  @IsString()
  note?: string;
}

export class TermDiscountHistoryQueryDto {
  @ApiPropertyOptional({ enum: VERTICALS })
  @IsOptional()
  @IsIn(VERTICALS)
  verticalCode?: string;

  @ApiPropertyOptional({ enum: PLANS })
  @IsOptional()
  @IsIn(PLANS)
  planCode?: string;

  @ApiPropertyOptional({ enum: TERMS })
  @IsOptional()
  @IsInt()
  termMonths?: number;
}

export class UpdatePlanDto {
  @ApiProperty({ enum: PLANS })
  @IsIn(PLANS)
  plan!: (typeof PLANS)[number];
}

export class SetFeatureOverrideDto {
  @ApiProperty({ example: 'kitchenDisplay' })
  @IsString()
  @IsNotEmpty()
  feature!: string;

  // boolean | number | null  (null = quitar override, hereda del plan).
  // @Allow lo whitelistea sin imponer un tipo (la validación fina se hace en el service).
  @ApiProperty({
    description: 'boolean | number | null (null quita el override)',
  })
  @Allow()
  value!: boolean | number | null;

  // Solo con value=true: la feature queda activa por esa cantidad de días y
  // luego vuelve a lo que diga el plan. Sin días, queda hasta que se cambie.
  @ApiPropertyOptional({ description: 'Días de vigencia (solo con value=true)' })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(365)
  days?: number;
}

export class SetTenantStatusDto {
  @ApiProperty({ enum: TENANT_STATUSES })
  @IsIn(TENANT_STATUSES)
  status!: (typeof TENANT_STATUSES)[number];
}

export class UpdateSubscriptionDto {
  @ApiPropertyOptional({ enum: PLANS })
  @IsOptional()
  @IsIn(PLANS)
  plan?: (typeof PLANS)[number];

  @ApiPropertyOptional({ enum: BILLING_CYCLES })
  @IsOptional()
  @IsIn(BILLING_CYCLES)
  billingCycle?: (typeof BILLING_CYCLES)[number];

  @ApiPropertyOptional({ example: '2026-12-31T00:00:00.000Z' })
  @IsOptional()
  @IsISO8601()
  currentPeriodEnd?: string;

  @ApiPropertyOptional({ example: '2026-12-31T00:00:00.000Z' })
  @IsOptional()
  @IsISO8601()
  nextPaymentDueAt?: string;

  @ApiPropertyOptional({ example: 129000 })
  @IsOptional()
  @IsInt()
  @Min(0)
  priceCOP?: number;

  @ApiPropertyOptional({ example: 32 })
  @IsOptional()
  @IsInt()
  @Min(0)
  priceUSD?: number;

  // Términos comerciales: lista vs pactado. El descuento se deriva (lista − pactado).
  @ApiPropertyOptional({ example: 130000, description: 'Precio de lista COP' })
  @IsOptional()
  @IsInt()
  @Min(0)
  listPriceCOP?: number;

  @ApiPropertyOptional({ example: 33, description: 'Precio de lista USD' })
  @IsOptional()
  @IsInt()
  @Min(0)
  listPriceUSD?: number;

  @ApiPropertyOptional({ example: 92000, description: 'Precio pactado COP' })
  @IsOptional()
  @IsInt()
  @Min(0)
  agreedPriceCOP?: number;

  @ApiPropertyOptional({ example: 23, description: 'Precio pactado USD' })
  @IsOptional()
  @IsInt()
  @Min(0)
  agreedPriceUSD?: number;

  @ApiPropertyOptional({ example: 'Cliente fundador' })
  @IsOptional()
  @IsString()
  discountReason?: string;

  @ApiPropertyOptional({ example: 'platform-admin' })
  @IsOptional()
  @IsString()
  discountApprovedBy?: string;

  @ApiPropertyOptional({
    enum: ['welcome_bonus', 'promo', 'loyalty', 'partner', 'manual'],
    description: 'Tipo de descuento, para reportar por tipo',
  })
  @IsOptional()
  @IsIn(['welcome_bonus', 'promo', 'loyalty', 'partner', 'manual'])
  discountKind?: string;

  @ApiPropertyOptional({ example: '2026-12-18', description: 'Día Colombia' })
  @IsOptional()
  @IsISO8601()
  discountStartsAt?: string;

  /**
   * Último día (Colombia) en que aplica el precio pactado. Un cobro con fecha
   * posterior va con la tarifa de lista. null = quitar la fecha (permanente).
   */
  @ApiPropertyOptional({ example: '2027-01-16', nullable: true })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsISO8601()
  discountEndsAt?: string | null;

  /**
   * true = quitar el precio fijo: la cuenta vuelve a cobrarse con la tarifa de
   * lista vigente en cada fecha de cobro. Ignora los precios que vengan.
   */
  @ApiPropertyOptional({ example: true })
  @IsOptional()
  @IsBoolean()
  followListPrice?: boolean;
}

export class SubscriptionActionDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  reason?: string;
}

/** Borrado definitivo de un negocio: doble confirmación + motivo. */
export class DeleteTenantDto {
  @ApiProperty({ description: 'El slug del negocio, escrito a mano' })
  @IsString()
  @IsNotEmpty()
  confirmText!: string;

  @ApiProperty({ description: 'Por qué se borra (queda en el historial)' })
  @IsString()
  @MinLength(10)
  @MaxLength(500)
  reason!: string;

  @ApiPropertyOptional({
    description: 'Obligatorio si el negocio tiene pagos registrados',
  })
  @IsOptional()
  @IsBoolean()
  acknowledgePayments?: boolean;
}

export class SetUserStatusDto {
  @ApiProperty({ enum: USER_STATUSES })
  @IsIn(USER_STATUSES)
  status!: (typeof USER_STATUSES)[number];
}

export class SetUserPhoneDto {
  @ApiPropertyOptional({
    example: '3132542284',
    description:
      'Celular con el que esta persona le escribe al WhatsApp de Lynko. Vacío lo borra.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(20)
  phone?: string;
}

const CURRENCIES = ['COP', 'USD'] as const;
const PAYMENT_KINDS = ['payment', 'bonus', 'credit'] as const;

/** Canales de cobro con trazabilidad interna (cuenta de abono, comisión, fecha). */
export const PAYMENT_CHANNELS = [
  'DATAFONO',
  'LINK',
  'TRANSFER',
  'CASH',
  'OTHER',
] as const;

/** Trazabilidad interna de un pago: NO la ve el cliente ni cambia su comprobante. */
export class UpdatePaymentTraceDto {
  @ApiPropertyOptional({ enum: PAYMENT_CHANNELS })
  @IsOptional()
  @IsIn(PAYMENT_CHANNELS)
  channel?: (typeof PAYMENT_CHANNELS)[number];

  @ApiPropertyOptional({ example: 'Bancolombia' })
  @IsOptional()
  @IsString()
  @MaxLength(80)
  settlementAccount?: string;

  @ApiPropertyOptional({ description: 'Comisión + IVA descontados (COP)' })
  @IsOptional()
  @IsInt()
  @Min(0)
  feeCOP?: number;

  @ApiPropertyOptional({
    description:
      'Retenciones descontadas por el adquirente (retefuente, ICA, IVA). No es gasto: anticipo de impuestos (COP)',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  withholdingCOP?: number;

  @ApiPropertyOptional({ description: 'Lo que llegó neto a la cuenta (COP)' })
  @IsOptional()
  @IsInt()
  @Min(0)
  netCOP?: number;

  @ApiPropertyOptional({
    example: '2026-11-23',
    description: 'Día en que se espera el abono (YYYY-MM-DD)',
  })
  @IsOptional()
  @IsISO8601()
  expectedSettlementAt?: string;

  @ApiPropertyOptional({
    example: '2026-11-23',
    nullable: true,
    description: 'Día en que llegó de verdad (YYYY-MM-DD). null = en camino.',
  })
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsISO8601()
  settledAt?: string | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500)
  internalNote?: string;
}

/** Plan pagado en cuotas: une este pago con los demás del mismo plan. */
export class PaymentInstallmentDto {
  @ApiPropertyOptional({
    description:
      'Grupo del plan. Vacío en la cuota 1 (se crea); obligatorio desde la 2.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  groupId?: string;

  @ApiProperty({ example: 1, description: 'Número de esta cuota' })
  @IsInt()
  @Min(1)
  number!: number;

  @ApiProperty({ example: 2, description: 'Cuotas del plan completo' })
  @IsInt()
  @Min(2)
  total!: number;

  @ApiProperty({ example: 726000, description: 'Total acordado del plan (neto)' })
  @IsInt()
  @Min(1)
  planTotal!: number;

  @ApiPropertyOptional({
    example: 876000,
    description: 'El plan a precio de lista mensual (para calcular el ahorro)',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  planListTotal?: number;

  @ApiPropertyOptional({ description: 'Fecha estimada de la próxima cuota' })
  @IsOptional()
  @IsISO8601()
  nextDueAt?: string;

  @ApiPropertyOptional({ description: 'Valor estimado de la próxima cuota' })
  @IsOptional()
  @IsInt()
  @Min(0)
  nextDueAmount?: number;
}

export class CreatePaymentDto {
  @ApiProperty({ example: 129000, description: 'Monto neto recibido' })
  @IsInt()
  @Min(0)
  amount!: number;

  @ApiPropertyOptional({
    enum: PAYMENT_KINDS,
    default: 'payment',
    description:
      "'payment' = plata que entró · 'bonus' = mes de cortesía · 'credit' = nota crédito. bonus/credit NO suman a ingresos.",
  })
  @IsOptional()
  @IsIn(PAYMENT_KINDS)
  kind?: (typeof PAYMENT_KINDS)[number];

  @ApiPropertyOptional({
    example: 130000,
    description: 'Precio de lista del plan al momento del cobro',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  officialPrice?: number;

  @ApiPropertyOptional({
    example: 38000,
    description: 'Descuento/bono aplicado sobre el precio de lista',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  discountApplied?: number;

  @ApiPropertyOptional({ example: 'Cliente fundador' })
  @IsOptional()
  @IsString()
  discountReason?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  receiptUrl?: string;

  @ApiPropertyOptional({ enum: CURRENCIES, default: 'COP' })
  @IsOptional()
  @IsIn(CURRENCIES)
  currency?: (typeof CURRENCIES)[number];

  @ApiPropertyOptional({ enum: BILLING_CYCLES })
  @IsOptional()
  @IsIn(BILLING_CYCLES)
  billingCycle?: (typeof BILLING_CYCLES)[number];

  @ApiProperty({ example: '2026-06-01T00:00:00.000Z' })
  @IsISO8601()
  periodStart!: string;

  @ApiProperty({
    example: '2026-07-01T00:00:00.000Z',
    description:
      'Fin del periodo cubierto; futuro/multi-ciclo = pago anticipado',
  })
  @IsISO8601()
  periodEnd!: string;

  @ApiPropertyOptional({ description: 'Fecha del pago (default: ahora)' })
  @IsOptional()
  @IsISO8601()
  paidAt?: string;

  @ApiPropertyOptional({ example: 'transfer' })
  @IsOptional()
  @IsString()
  method?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  reference?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  note?: string;

  @ApiPropertyOptional({
    default: true,
    description:
      'Si true, mueve subscription.currentPeriodEnd = periodEnd y reactiva (pago anticipado)',
  })
  @IsOptional()
  @IsBoolean()
  extendPeriod?: boolean;

  @ApiPropertyOptional({
    enum: [1, 3, 6, 12],
    description:
      'Plan contratado (meses). El servidor congela la tarifa vigente de la tabla como nota legal del comprobante.',
  })
  @IsOptional()
  @IsIn([1, 3, 6, 12])
  termMonths?: 1 | 3 | 6 | 12;

  @ApiPropertyOptional({ type: PaymentInstallmentDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => PaymentInstallmentDto)
  installment?: PaymentInstallmentDto;

  @ApiPropertyOptional({ type: UpdatePaymentTraceDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => UpdatePaymentTraceDto)
  trace?: UpdatePaymentTraceDto;
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MESSAGE = 'La fecha debe tener el formato AAAA-MM-DD';

/** Anular un pago mal registrado (p. ej. duplicado). */
export class VoidPaymentDto {
  @ApiProperty({ example: 'Pago registrado dos veces' })
  @IsString()
  @Matches(/\S.*\S.*\S/s, { message: 'Escribe el motivo' })
  @MaxLength(300)
  reason!: string;

  @ApiPropertyOptional({
    example: '2027-01-16',
    description:
      'Día en que debe quedar la vigencia de la cuenta. Sin él, no se mueve.',
  })
  @IsOptional()
  @IsISO8601({ strict: true })
  @Matches(DAY_RE, { message: DAY_MESSAGE })
  currentPeriodEnd?: string;
}

/** Corregir los datos de un pago ya registrado. Lo que no llega, no cambia. */
export class CorrectPaymentDto extends VoidPaymentDto {
  @ApiPropertyOptional({ example: '2026-12-16' })
  @IsOptional()
  @IsISO8601({ strict: true })
  @Matches(DAY_RE, { message: DAY_MESSAGE })
  periodStart?: string;

  @ApiPropertyOptional({ example: '2027-01-16' })
  @IsOptional()
  @IsISO8601({ strict: true })
  @Matches(DAY_RE, { message: DAY_MESSAGE })
  periodEnd?: string;

  @ApiPropertyOptional({ example: '2026-12-19' })
  @IsOptional()
  @IsISO8601({ strict: true })
  @Matches(DAY_RE, { message: DAY_MESSAGE })
  paidAt?: string;

  @ApiPropertyOptional({ example: 27800 })
  @IsOptional()
  @IsInt()
  @Min(0)
  amount?: number;

  @ApiPropertyOptional({ example: 'bre_b' })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(40)
  method?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(120)
  reference?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class UpsertBillingContactDto {
  @ApiProperty({ example: 'Lisdreth Natalia Perilla' })
  @IsString()
  @IsNotEmpty()
  name!: string;

  @ApiPropertyOptional({ example: 'Dueño' })
  @IsOptional()
  @IsString()
  role?: string;

  @ApiProperty({ example: '+57 312 4758685' })
  @IsString()
  @IsNotEmpty()
  phone!: string;

  @ApiPropertyOptional({ example: '+57 312 4758685' })
  @IsOptional()
  @IsString()
  whatsapp?: string;

  @ApiPropertyOptional({ example: 'ruta43grillburger@gmail.com' })
  @IsOptional()
  @IsString()
  email?: string;

  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  isPrimary?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  notes?: string;
}

export class UpdateBillingContactDto {
  @ApiPropertyOptional({ example: 'Lisdreth Natalia Perilla' })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  name?: string;

  @ApiPropertyOptional({ example: 'Dueño' })
  @IsOptional()
  @IsString()
  role?: string;

  @ApiPropertyOptional({ example: '+57 312 4758685' })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  phone?: string;

  @ApiPropertyOptional({ example: '+57 312 4758685' })
  @IsOptional()
  @IsString()
  whatsapp?: string;

  @ApiPropertyOptional({ example: 'ruta43grillburger@gmail.com' })
  @IsOptional()
  @IsString()
  email?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isPrimary?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  notes?: string;
}

export class PlatformFinanceQueryDto {
  @ApiPropertyOptional({ enum: PERIODS, default: 'month' })
  @IsOptional()
  @IsIn(PERIODS)
  period?: (typeof PERIODS)[number];

  @ApiPropertyOptional({
    example: '2026-06-01T00:00:00.000Z',
    description: 'Required when period=custom',
  })
  @IsOptional()
  @IsDateString()
  dateFrom?: string;

  @ApiPropertyOptional({
    example: '2026-06-30T23:59:59.999Z',
    description: 'Required when period=custom',
  })
  @IsOptional()
  @IsDateString()
  dateTo?: string;
}

export class PlatformFinanceMonthQueryDto {
  @ApiPropertyOptional({ example: '2026-06' })
  @IsOptional()
  @IsString()
  month?: string;
}

const PLATFORM_EXPENSE_CATEGORIES = [
  'infra',
  'marketing',
  'payroll',
  'tools',
  'support',
  'taxes',
  // Comisiones de pasarela. Es plata que salió, no un descuento: ver
  // docs/PLAN_PASARELA_WOMPI.md §4.
  'fees',
  'other',
] as const;

const EXPENSE_KINDS = ['one_time', 'recurring'] as const;
const EXPENSE_STATUSES = ['paid', 'pending'] as const;
const EXPENSE_NATURES = ['recurring', 'variable', 'extraordinary'] as const;
const RECURRENCES = ['weekly', 'monthly', 'quarterly', 'yearly'] as const;

export class CreatePlatformExpenseDto {
  @ApiProperty({ enum: PLATFORM_EXPENSE_CATEGORIES })
  @IsIn(PLATFORM_EXPENSE_CATEGORIES)
  category!: (typeof PLATFORM_EXPENSE_CATEGORIES)[number];

  @ApiProperty({ example: 'Vercel Pro' })
  @IsString()
  @IsNotEmpty()
  concept!: string;

  @ApiPropertyOptional({ example: 'Vercel' })
  @IsOptional()
  @IsString()
  vendor?: string;

  @ApiProperty({ example: 95000, description: 'Monto entero' })
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  amount!: number;

  @ApiPropertyOptional({ enum: CURRENCIES, default: 'COP' })
  @IsOptional()
  @IsIn(CURRENCIES)
  currency?: (typeof CURRENCIES)[number];

  @ApiPropertyOptional({ enum: EXPENSE_KINDS, default: 'one_time' })
  @IsOptional()
  @IsIn(EXPENSE_KINDS)
  kind?: (typeof EXPENSE_KINDS)[number];

  @ApiPropertyOptional({ enum: EXPENSE_NATURES })
  @IsOptional()
  @IsIn(EXPENSE_NATURES)
  nature?: (typeof EXPENSE_NATURES)[number];

  @ApiPropertyOptional({
    example: 3230,
    description: 'TRM usada (COP por USD)',
  })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(1)
  exchangeRate?: number;

  @ApiPropertyOptional({
    enum: EXPENSE_STATUSES,
    description:
      "'pending' = factura por pagar (no suma al gasto) · 'paid' = ya salió la plata",
  })
  @IsOptional()
  @IsIn(EXPENSE_STATUSES)
  status?: (typeof EXPENSE_STATUSES)[number];

  @ApiProperty({
    example: '2026-06-09T00:00:00.000Z',
    description: 'Fecha de caja: en qué periodo suma el gasto',
  })
  @IsISO8601()
  incurredAt!: string;

  @ApiPropertyOptional({
    example: '2026-06-08T12:00:00.000Z',
    description:
      'Fecha programada de pago (vencimiento). Distinta de incurredAt, que es cuando salió la plata.',
  })
  @IsOptional()
  @IsISO8601()
  dueAt?: string;

  @ApiPropertyOptional({ description: 'Inicio del periodo que cubre el gasto' })
  @IsOptional()
  @IsISO8601()
  periodStart?: string;

  @ApiPropertyOptional({ description: 'Fin del periodo que cubre el gasto' })
  @IsOptional()
  @IsISO8601()
  periodEnd?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  note?: string;
}

export class UpdatePlatformExpenseDto {
  @ApiPropertyOptional({ enum: PLATFORM_EXPENSE_CATEGORIES })
  @IsOptional()
  @IsIn(PLATFORM_EXPENSE_CATEGORIES)
  category?: (typeof PLATFORM_EXPENSE_CATEGORIES)[number];

  @ApiPropertyOptional({ example: 'Vercel Pro' })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  concept?: string;

  @ApiPropertyOptional({ example: 'Vercel' })
  @IsOptional()
  @IsString()
  vendor?: string;

  @ApiPropertyOptional({ example: 95000 })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  amount?: number;

  @ApiPropertyOptional({ enum: CURRENCIES })
  @IsOptional()
  @IsIn(CURRENCIES)
  currency?: (typeof CURRENCIES)[number];

  @ApiPropertyOptional({ enum: EXPENSE_KINDS })
  @IsOptional()
  @IsIn(EXPENSE_KINDS)
  kind?: (typeof EXPENSE_KINDS)[number];

  @ApiPropertyOptional({ enum: EXPENSE_NATURES })
  @IsOptional()
  @IsIn(EXPENSE_NATURES)
  nature?: (typeof EXPENSE_NATURES)[number];

  @ApiPropertyOptional({
    example: 3230,
    description: 'TRM usada (COP por USD)',
  })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(1)
  exchangeRate?: number;

  @ApiPropertyOptional({
    enum: EXPENSE_STATUSES,
    description:
      "'pending' = factura por pagar (no suma al gasto) · 'paid' = ya salió la plata",
  })
  @IsOptional()
  @IsIn(EXPENSE_STATUSES)
  status?: (typeof EXPENSE_STATUSES)[number];

  @ApiPropertyOptional({ example: '2026-06-09T00:00:00.000Z' })
  @IsOptional()
  @IsISO8601()
  incurredAt?: string;

  @ApiPropertyOptional({ description: 'Fecha programada de pago (vencimiento)' })
  @IsOptional()
  @IsISO8601()
  dueAt?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsISO8601()
  periodStart?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsISO8601()
  periodEnd?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  note?: string;
}

// ─── Gastos recurrentes (compromisos) ────────────────────────────────────────

export class CreateRecurringExpenseDto {
  @ApiProperty({ enum: PLATFORM_EXPENSE_CATEGORIES })
  @IsIn(PLATFORM_EXPENSE_CATEGORIES)
  category!: (typeof PLATFORM_EXPENSE_CATEGORIES)[number];

  @ApiProperty({ example: 'Dominio lynko.com' })
  @IsString()
  @IsNotEmpty()
  concept!: string;

  @ApiPropertyOptional({ example: 'Namecheap' })
  @IsOptional()
  @IsString()
  vendor?: string;

  @ApiProperty({ example: 52000 })
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  amount!: number;

  @ApiPropertyOptional({ enum: CURRENCIES, default: 'COP' })
  @IsOptional()
  @IsIn(CURRENCIES)
  currency?: (typeof CURRENCIES)[number];

  @ApiProperty({ enum: RECURRENCES, default: 'monthly' })
  @IsIn(RECURRENCES)
  recurrence!: (typeof RECURRENCES)[number];

  @ApiProperty({ example: '2026-03-12T00:00:00.000Z' })
  @IsISO8601()
  startsAt!: string;

  @ApiPropertyOptional({ description: 'null/omitido = indefinido' })
  @IsOptional()
  @IsISO8601()
  endsAt?: string;

  @ApiPropertyOptional({
    default: true,
    description: 'Generar automáticamente los cobros vencidos',
  })
  @IsOptional()
  @IsBoolean()
  autoGenerate?: boolean;

  @ApiPropertyOptional({
    default: true,
    description:
      'Si true, genera de una el cobro de startsAt (ya se pagó al contratar)',
  })
  @IsOptional()
  @IsBoolean()
  chargeOnCreate?: boolean;

  @ApiPropertyOptional({
    enum: ['paid', 'pending'],
    default: 'paid',
    description:
      'Estado de los ciclos de meses ya cerrados: paid = ya pagados (histórico) · pending = quedan por pagar.',
  })
  @IsOptional()
  @IsIn(['paid', 'pending'])
  pastCyclesStatus?: 'paid' | 'pending';

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  note?: string;
}

/** Qué hacer con los ciclos de meses ya cerrados al crear o poner al día un contrato. */
export const PAST_CYCLE_STATUSES = ['paid', 'pending'] as const;

export class BackfillRecurringExpenseDto {
  @ApiPropertyOptional({
    enum: PAST_CYCLE_STATUSES,
    default: 'paid',
    description:
      'paid = histórico ya pagado · pending = quedan por pagar (se deben). El del mes en curso siempre queda por confirmar.',
  })
  @IsOptional()
  @IsIn(PAST_CYCLE_STATUSES)
  pastCyclesStatus?: (typeof PAST_CYCLE_STATUSES)[number];
}

export class UpdateRecurringExpenseDto {
  @ApiPropertyOptional({ enum: PLATFORM_EXPENSE_CATEGORIES })
  @IsOptional()
  @IsIn(PLATFORM_EXPENSE_CATEGORIES)
  category?: (typeof PLATFORM_EXPENSE_CATEGORIES)[number];

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  concept?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  vendor?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  amount?: number;

  @ApiPropertyOptional({ enum: CURRENCIES })
  @IsOptional()
  @IsIn(CURRENCIES)
  currency?: (typeof CURRENCIES)[number];

  @ApiPropertyOptional({ enum: RECURRENCES })
  @IsOptional()
  @IsIn(RECURRENCES)
  recurrence?: (typeof RECURRENCES)[number];

  @ApiPropertyOptional({
    description:
      'Primer cobro del contrato. Cambiarlo no crea ni borra cobros: para poner al día los ciclos anteriores usa "backfill".',
  })
  @IsOptional()
  @IsISO8601()
  startsAt?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsISO8601()
  endsAt?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsISO8601()
  nextChargeAt?: string;

  @ApiPropertyOptional({ description: 'false = dar de baja el compromiso' })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  autoGenerate?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  note?: string;
}

const PLATFORM_GOAL_METRICS = [
  'revenue_cop',
  'profit_cop',
  'mrr_cop',
  'payments_count',
  'active_tenants',
] as const;

export class UpsertPlatformFinanceGoalDto {
  @ApiProperty({ example: '2026-06' })
  @IsString()
  periodMonth!: string;

  @ApiProperty({ enum: PLATFORM_GOAL_METRICS })
  @IsIn(PLATFORM_GOAL_METRICS)
  metric!: (typeof PLATFORM_GOAL_METRICS)[number];

  @ApiProperty({ example: 5000000 })
  @IsInt()
  @Min(0)
  target!: number;
}

export class UpdatePlatformFinanceGoalDto {
  @ApiPropertyOptional({ example: 5000000 })
  @IsOptional()
  @IsInt()
  @Min(0)
  target?: number;
}

// ─── Skills de Alexa (super-admin) ──────────────────────────────────────────
// Hoy solo desde plataforma. Cuando se abra al tenant, estos DTO se reusan y
// el `tenantId` deja de venir del cuerpo: sale del contexto.
// Ver docs/ALEXA_SELF_SERVICE_PLAN.md §5.

export class UpsertAlexaSkillDto {
  @ApiProperty({ example: 'amzn1.ask.skill.708ad601-...' })
  @IsString()
  @IsNotEmpty()
  applicationId!: string;

  @ApiProperty({ example: 'Bella Chic' })
  @IsString()
  @IsNotEmpty()
  label!: string;

  @ApiPropertyOptional({
    description: 'Null = skill de plataforma, ve todos los negocios.',
  })
  @IsOptional()
  @IsString()
  tenantId?: string | null;

  @ApiProperty({ description: 'Usuario cuyos permisos usa la skill.' })
  @IsString()
  @IsNotEmpty()
  actingUserId!: string;

  @ApiPropertyOptional({ minimum: 1, maximum: 30, default: 7 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(30)
  ttlDays?: number;

  @ApiPropertyOptional({ description: 'Solo este Echo podrá consultar.' })
  @IsOptional()
  @IsString()
  alexaDeviceId?: string | null;

  @ApiPropertyOptional({ default: true })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class SetAlexaPhraseDto {
  @ApiProperty({
    description: 'Tres palabras o más, sin números. Se guarda solo su hash.',
  })
  @IsString()
  @IsNotEmpty()
  phrase!: string;
}
