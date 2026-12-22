import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { PROMOTION_DISCOUNT_TYPES } from '../promotion-pricing';

const DAY_REGEX = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Qué se cobra cuando esta promoción coincide con otra. Se escribe desde el
 * punto de vista de la que se guarda, porque una nueva aún no tiene id.
 */
export class PromotionConflictChoiceDto {
  @IsString()
  otherPromotionId: string;

  @IsIn(['KEEP_THIS', 'KEEP_OTHER', 'BOTH'])
  choice: 'KEEP_THIS' | 'KEEP_OTHER' | 'BOTH';
}

export class UpsertPromotionDto {
  @IsString()
  @MinLength(2)
  @MaxLength(80)
  name: string;

  @IsIn(PROMOTION_DISCOUNT_TYPES)
  discountType: (typeof PROMOTION_DISCOUNT_TYPES)[number];

  /** PERCENT: 1–100. FIXED_PRICE: precio final. AMOUNT_OFF: pesos menos. */
  @IsInt()
  @Min(0)
  @Max(100_000_000)
  discountValue: number;

  @IsOptional()
  @Matches(DAY_REGEX, { message: 'startsOn debe ser YYYY-MM-DD' })
  startsOn?: string | null;

  @IsOptional()
  @Matches(DAY_REGEX, { message: 'endsOn debe ser YYYY-MM-DD' })
  endsOn?: string | null;

  /** 0=domingo … 6=sábado. Vacío = todos los días. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(7)
  @IsInt({ each: true })
  @Min(0, { each: true })
  @Max(6, { each: true })
  weekdays?: number[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @IsString({ each: true })
  productIds?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  categoryIds?: string[];

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => PromotionConflictChoiceDto)
  conflictResolutions?: PromotionConflictChoiceDto[];
}

export class TogglePromotionDto {
  @IsBoolean()
  isActive: boolean;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => PromotionConflictChoiceDto)
  conflictResolutions?: PromotionConflictChoiceDto[];
}
