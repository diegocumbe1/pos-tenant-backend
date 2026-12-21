import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  Max,
  ValidateNested,
} from 'class-validator';

export class ComboComponentDto {
  @IsString()
  productId: string;

  @IsInt()
  @Min(1)
  @Max(20)
  qty: number;
}

export class UpsertComboDto {
  @IsString()
  @MaxLength(120)
  name: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  @IsOptional()
  @IsString()
  emoji?: string;

  @IsOptional()
  @IsString({ each: true })
  imageUrls?: string[];

  /** Vacío = categoría "Combos", que se crea sola la primera vez. */
  @IsOptional()
  @IsString()
  categoryId?: string;

  @IsInt()
  @Min(0)
  priceCOP: number;

  @IsOptional()
  @IsBoolean()
  isAvailable?: boolean;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(15)
  @ValidateNested({ each: true })
  @Type(() => ComboComponentDto)
  items: ComboComponentDto[];
}
