import { MoneyAccountType } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsEnum,
  IsIn,
  IsISO8601,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { CLOSING_KINDS, type ClosingKind } from '../closing-window';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** Qué era la diferencia de un cierre. */
export const CLOSING_RESOLUTIONS = ['OWNER', 'LOST', 'SURPLUS'] as const;
export type ClosingResolution = (typeof CLOSING_RESOLUTIONS)[number];

export class ResolveClosingDto {
  /** OWNER: la puso o la sacó el dueño. LOST: nunca apareció. SURPLUS: sobró. */
  @IsIn(CLOSING_RESOLUTIONS)
  resolution: ClosingResolution;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  note?: string;
}

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Los medios de cobro que pueden caer en una cuenta por defecto. */
export const ACCOUNT_METHODS = [
  'CASH',
  'TRANSFER',
  'CARD',
  'FINANCING',
  'OTHER',
] as const;

export class CreateMoneyAccountDto {
  @IsString()
  @MinLength(1)
  @MaxLength(60)
  name!: string;

  @IsEnum(MoneyAccountType)
  type!: MoneyAccountType;

  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsIn(ACCOUNT_METHODS as unknown as string[], { each: true })
  defaultForMethods?: string[];
}

export class UpdateMoneyAccountDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(60)
  name?: string;

  @IsOptional()
  @IsEnum(MoneyAccountType)
  type?: MoneyAccountType;

  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsIn(ACCOUNT_METHODS as unknown as string[], { each: true })
  defaultForMethods?: string[];

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class ClosingLineDto {
  @IsString()
  @MaxLength(40)
  accountId!: string;

  /** Lo que hay de verdad. Un sobregiro se escribe en negativo. */
  @IsInt()
  countedCOP!: number;

  /** De eso, cuánto queda de base. Sin decirlo, se guardan primero los billetes. */
  @IsOptional()
  @IsInt()
  @Min(0)
  keepCOP?: number;

  /**
   * Banco o billetera: lo que entró ese día por transferencias de clientes, en vez
   * del saldo. Lynko arma el saldo con lo que traía y lo que se movió aparte.
   */
  @IsOptional()
  @IsInt()
  @Min(0)
  salesInCOP?: number;
}

/** Qué periodo cubriría un cierre, antes de contar. */
export class ClosingCoverageDto {
  @IsOptional()
  @Matches(DAY)
  day?: string;

  @IsOptional()
  @Matches(TIME)
  time?: string;

  @IsOptional()
  @IsIn(CLOSING_KINDS as unknown as string[])
  kind?: ClosingKind;
}

export class ClosingPreviewDto {
  /** Día calendario Colombia. Por defecto, hoy. */
  @IsOptional()
  @Matches(DAY)
  day?: string;

  /**
   * A qué hora se contó, 'HH:mm' Colombia. Antes de las 5:00 es la madrugada
   * siguiente a `day`. Sin hora: ahora, o el final del día si es uno anterior.
   */
  @IsOptional()
  @Matches(TIME)
  time?: string;

  /**
   * El corte exacto que devolvió la revisión. Al guardar manda sobre `time`: lo
   * vendido entre revisar y guardar es del siguiente cierre.
   */
  @IsOptional()
  @IsISO8601()
  closedAt?: string;

  /** Jornada, día, semana o rango. */
  @IsOptional()
  @IsIn(CLOSING_KINDS as unknown as string[])
  kind?: ClosingKind;

  /** El cierre que se corrige: se vuelve a contar lo mismo, a la misma hora. */
  @IsOptional()
  @IsString()
  @MaxLength(40)
  correctsId?: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => ClosingLineDto)
  lines!: ClosingLineDto[];
}

export class CreateClosingDto extends ClosingPreviewDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;

  /** Efectivo que queda en el cajón; el resto se guarda. Sin decirlo, queda todo. */
  @IsOptional()
  @IsInt()
  @Min(0)
  baseCOP?: number;

  /** Dónde se guarda el resto. Sin decirlo, en "Caja fuerte". */
  @IsOptional()
  @IsString()
  @MaxLength(40)
  storeAccountId?: string;

  /** Sugerir esta misma base en los próximos cierres. */
  @IsOptional()
  @IsBoolean()
  keepBase?: boolean;

  /** Ya había un cierre ese día y se quiere corregir. */
  @IsOptional()
  @IsBoolean()
  replace?: boolean;
}

export class CreateTransferDto {
  @IsString()
  @MaxLength(40)
  fromAccountId!: string;

  @IsString()
  @MaxLength(40)
  toAccountId!: string;

  @IsInt()
  @Min(1)
  amountCOP!: number;

  @Matches(DAY)
  occurredOn!: string;

  /**
   * Ese día ya se cerró caja: true = fue antes de contar y entra en ese cierre;
   * false = fue después y cuenta para el siguiente. Sin decirlo: uno de hoy es
   * posterior y uno de un día pasado es algo que faltó anotar.
   */
  @IsOptional()
  @IsBoolean()
  beforeClosing?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  note?: string;
}

/** Decir de qué cuenta salió un movimiento que se quedó sin cuenta. */
export class AssignAccountDto {
  @IsIn(['EXPENSE', 'CAPITAL'])
  origin!: 'EXPENSE' | 'CAPITAL';

  @IsString()
  @MaxLength(40)
  refId!: string;

  @IsString()
  @MaxLength(40)
  moneyAccountId!: string;
}

/** Rango de días para ver cuánto había en cada cuenta al final de cada uno. */
export class AccountsByDayQueryDto {
  @Matches(DAY)
  from!: string;

  @Matches(DAY)
  to!: string;
}
