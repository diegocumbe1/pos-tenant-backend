import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsNumber,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';

const PAYMENT_METHODS = ['cash', 'qr', 'transfer', 'card', 'service'] as const;
const CARD_TYPES = ['credit', 'debit'] as const;

export class PaymentContributionDto {
  @IsIn(PAYMENT_METHODS)
  method: string;

  @IsInt()
  @Min(1)
  amount: number;

  @IsOptional()
  @IsIn(CARD_TYPES)
  cardType?: string;

  // Solo efectivo: con cuánto pagó el cliente y el vuelto entregado.
  @IsOptional()
  @IsInt()
  @Min(0)
  cashReceived?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  cashChange?: number;
}

export class PaymentItemDto {
  @IsString()
  productId: string;

  @IsString()
  name: string;

  @IsInt()
  @Min(1)
  qty: number;

  @IsInt()
  @Min(0)
  priceCOP: number;
}

export const DISCOUNT_REASONS = [
  'frequent',
  'compensation',
  'employee',
  'negotiation',
  'other',
] as const;

/** Descuento manual en caja (F2B). Lo que manda es amountCOP; pct es referencia. */
export class PaymentDiscountDto {
  @IsInt()
  @Min(1)
  amountCOP: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  pct?: number;

  @IsIn(DISCOUNT_REASONS)
  reason: (typeof DISCOUNT_REASONS)[number];

  /** Obligatorio con reason = 'other'. */
  @IsOptional()
  @IsString()
  @MaxLength(120)
  reasonNote?: string;

  /** El cajero vio el aviso "esta cuenta ya tiene descuentos" y confirmó. */
  @IsOptional()
  @IsBoolean()
  confirmedPriorDiscounts?: boolean;
}

export class RegisterPaymentDto {
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => PaymentContributionDto)
  contributions: PaymentContributionDto[];

  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => PaymentItemDto)
  items: PaymentItemDto[];

  @IsInt()
  @Min(0)
  totalCOP: number;

  // Solo en un pago de servicio: para quién fue ("Don Carlos, dueño").
  @IsOptional()
  @IsString()
  @MaxLength(120)
  serviceNote?: string;

  // Nota interna del cobro ("pagó en efectivo, el vuelto fue por Nequi").
  @IsOptional()
  @IsString()
  @MaxLength(200)
  note?: string;

  // Descuento manual en caja: totalCOP = productos − amountCOP.
  @IsOptional()
  @ValidateNested()
  @Type(() => PaymentDiscountDto)
  discount?: PaymentDiscountDto;
}
