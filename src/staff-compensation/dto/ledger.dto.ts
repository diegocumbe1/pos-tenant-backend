import { LedgerEntryType, PaymentMethod } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsDateString,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

/**
 * Total real del mes, antes de incentivos y descuentos: reemplaza lo que daba
 * el contrato. Puede ser 0 (ese mes no trabajó).
 */
export class MonthSettlementDto {
  @IsInt()
  @Min(0)
  amount!: number;

  /** Por qué cambió. Obligatorio: es lo que explica la diferencia después. */
  @IsString()
  @MinLength(3)
  @MaxLength(600)
  note!: string;
}

/** Body de POST /staff/ledger. */
export class CreateLedgerEntryDto {
  @IsOptional()
  @IsString()
  tenantId?: string;

  @IsOptional()
  @IsString()
  branchId?: string;

  @IsString()
  staffId!: string;

  @IsString()
  @MaxLength(160)
  staffName!: string;

  @IsEnum(LedgerEntryType)
  type!: LedgerEntryType;

  /** Solo SETTLEMENT puede ser 0 (lo valida el servicio). */
  @IsInt()
  @Min(0)
  amount!: number;

  /** Período de nómina YYYY-MM. */
  @Matches(/^\d{4}-\d{2}$/, { message: 'period must be YYYY-MM' })
  period!: string;

  @IsOptional()
  @IsEnum(PaymentMethod)
  method?: PaymentMethod;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  accountLabel?: string;

  @IsOptional()
  @IsDateString()
  coversFrom?: string;

  @IsOptional()
  @IsDateString()
  coversTo?: string;

  @IsOptional()
  @IsString()
  @MaxLength(600)
  note?: string;

  /** Día en que se hizo (YYYY-MM-DD). Sin él, ahora. */
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'date must be YYYY-MM-DD' })
  date?: string;

  /** Con un pago: deja definido el total real del mes en la misma operación. */
  @IsOptional()
  @ValidateNested()
  @Type(() => MonthSettlementDto)
  settlement?: MonthSettlementDto;

  /** De qué cuenta del negocio salió (Caja). null = sin decir. */
  @IsOptional()
  @IsString()
  @MaxLength(40)
  moneyAccountId?: string | null;

  /** Lo pagó el dueño de su bolsillo: no tocó ninguna cuenta del negocio. */
  @IsOptional()
  @IsBoolean()
  paidOutsideBusiness?: boolean;
}

/** Body de PATCH /staff/ledger/:id — corregir un movimiento ya registrado. */
export class UpdateLedgerEntryDto {
  @IsOptional()
  @IsEnum(LedgerEntryType)
  type?: LedgerEntryType;

  @IsOptional()
  @IsInt()
  @Min(1)
  amount?: number;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}$/, { message: 'period must be YYYY-MM' })
  period?: string;

  // null = quitarlo (pasó a ser un incentivo o un descuento).
  @IsOptional()
  @IsEnum(PaymentMethod)
  method?: PaymentMethod | null;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  accountLabel?: string | null;

  // Día en que se hizo el pago (YYYY-MM-DD o ISO).
  @IsOptional()
  @IsDateString()
  date?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  note?: string | null;

  /** De qué cuenta del negocio salió (Caja). null = sin decir. */
  @IsOptional()
  @IsString()
  @MaxLength(40)
  moneyAccountId?: string | null;

  /** Lo pagó el dueño de su bolsillo: no tocó ninguna cuenta del negocio. */
  @IsOptional()
  @IsBoolean()
  paidOutsideBusiness?: boolean;
}

/** Query de GET /staff/compensation/earnings. */
export class EarningsQueryDto {
  @Matches(/^\d{4}-\d{2}$/, { message: 'period must be YYYY-MM' })
  period!: string;
}

/** Query de GET /staff/ledger. */
export class LedgerQueryDto {
  @IsOptional()
  @IsString()
  staffId?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}$/, { message: 'period must be YYYY-MM' })
  period?: string;
}
