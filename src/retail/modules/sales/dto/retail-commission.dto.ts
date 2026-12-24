import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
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
  ValidateNested,
} from 'class-validator';

export class CommissionSaleDto {
  @ApiProperty()
  @IsString()
  saleId!: string;

  @ApiPropertyOptional({
    example: 50000,
    description: 'Valor acordado. Omitir = el que da el % de la persona.',
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  amountCOP?: number;
}

export class ApplyCommissionsDto {
  @ApiProperty({ type: [CommissionSaleDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => CommissionSaleDto)
  sales!: CommissionSaleDto[];

  @ApiPropertyOptional({
    default: true,
    description:
      'Descontarla de una vez de lo que debe. false = queda pendiente.',
  })
  @IsOptional()
  @IsBoolean()
  discountFromDebt?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(300)
  note?: string;
}
