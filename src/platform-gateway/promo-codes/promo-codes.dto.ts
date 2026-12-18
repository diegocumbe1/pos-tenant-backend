import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsISO8601,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';

const PLANS = ['BASIC', 'PRO', 'PREMIUM'];
const VERTICALS = ['restaurant', 'barber', 'retail'];

export class CreatePromoCodeDto {
  @ApiProperty({ example: 'ALEX60' })
  @IsString()
  @MaxLength(40)
  code!: string;

  @ApiProperty({
    example: 60,
    description: 'Porcentaje de descuento (0,01–99)',
  })
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(99)
  percent!: number;

  @ApiPropertyOptional({ example: '60% en el primer mes, reel de Instagram' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  description?: string;

  @ApiPropertyOptional({ example: 'Reel Alex pausa' })
  @IsOptional()
  @IsString()
  @MaxLength(80)
  campaign?: string;

  @ApiPropertyOptional({ default: true })
  @IsOptional()
  @IsBoolean()
  newCustomersOnly?: boolean;

  @ApiPropertyOptional({
    example: [1],
    description: 'Vacío = cualquier término',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(4)
  @IsIn([1, 3, 6, 12], { each: true })
  termMonths?: number[];

  @ApiPropertyOptional({ example: [], description: 'Vacío = todos los planes' })
  @IsOptional()
  @IsArray()
  @IsIn(PLANS, { each: true })
  plans?: string[];

  @ApiPropertyOptional({
    example: [],
    description: 'Vacío = todas las verticales',
  })
  @IsOptional()
  @IsArray()
  @IsIn(VERTICALS, { each: true })
  verticals?: string[];

  @ApiPropertyOptional({ example: '2026-12-18', description: 'Día Colombia' })
  @IsOptional()
  @IsISO8601()
  validFrom?: string;

  @ApiPropertyOptional({
    example: '2026-12-31',
    description: 'Último día para EMITIR cobros con el código (día Colombia)',
  })
  @IsOptional()
  @IsISO8601()
  validUntil?: string;

  @ApiPropertyOptional({
    example: 50,
    description: 'Tope de usos. Vacío = sin tope',
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  maxRedemptions?: number;
}

export class UpdatePromoCodeDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  active?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString()
  @MaxLength(200)
  description?: string | null;

  @ApiPropertyOptional()
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString()
  @MaxLength(80)
  campaign?: string | null;

  @ApiPropertyOptional({ description: 'null = sin fecha de fin' })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsISO8601()
  validUntil?: string | null;

  @ApiPropertyOptional({ description: 'null = sin tope' })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsInt()
  @Min(1)
  maxRedemptions?: number | null;
}
