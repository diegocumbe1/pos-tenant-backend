import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUrl,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

export const BARBER_SERVICE_KINDS = [
  'SERVICE',
  'PLAN',
  'PACKAGE',
  'CLASS',
] as const;
export type BarberServiceKind = (typeof BARBER_SERVICE_KINDS)[number];

// Bloque de reserva adicional (modo recursos). minutes = duración del bloque;
// priceCOP opcional (null/omitido = se deriva de la tarifa por hora base).
export class DurationOptionDto {
  @IsInt()
  @Min(5)
  minutes!: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  priceCOP?: number | null;
}

export class CreateBarberServiceDto {
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;

  @IsInt()
  @Min(5)
  durationMin!: number;

  @IsInt()
  @Min(0)
  priceCOP!: number;

  // Costo de insumos del servicio. Sin él la vertical queda fuera del margen.
  @IsOptional()
  @IsInt()
  @Min(0)
  costCOP?: number;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => DurationOptionDto)
  @ArrayMaxSize(12)
  durationOptions?: DurationOptionDto[];

  @IsOptional()
  @IsString()
  color?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  imageUrls?: string[];

  @IsOptional()
  @IsString()
  @MaxLength(80)
  category?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  resultDuration?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  retouchPriceCOP?: number;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  retouchNote?: string;

  // Cada cuántos días toca volver. Estos SÍ calculan: arman la lista de
  // clientes por atender. null = este servicio no entra en esa lista.
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(3650)
  retouchAfterDays?: number | null;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(3650)
  maintenanceAfterDays?: number | null;

  // SERVICE | PLAN (mensualidad) | PACKAGE (N sesiones) | CLASS (clase con cupo).
  @IsOptional()
  @IsIn(BARBER_SERVICE_KINDS)
  kind?: BarberServiceKind;

  // PLAN/PACKAGE: días de vigencia. null = no vence.
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(3650)
  validityDays?: number | null;

  // PACKAGE (o PLAN con ingresos limitados): sesiones incluidas. null = ilimitado.
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1000)
  sessionsIncluded?: number | null;

  // PLAN: sesiones por mes de plan. null = sin cupo mensual.
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1000)
  sessionsPerMonth?: number | null;

  // PLAN con cupo mensual: true = las sesiones se acumulan entre meses.
  @IsOptional()
  @IsBoolean()
  sessionsAccumulate?: boolean;

  // CLASS: cupo por clase.
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(500)
  capacity?: number;

  @IsOptional()
  @IsUrl({ require_tld: false })
  primaryImageUrl?: string;

  // false = solo interno: no sale en el sitio ni en la reserva online.
  @IsOptional()
  @IsBoolean()
  showOnSite?: boolean;

  @IsOptional()
  @IsInt()
  sortOrder?: number;
}

export class UpdateBarberServiceDto {
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;

  @IsOptional()
  @IsInt()
  @Min(5)
  durationMin?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  priceCOP?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  costCOP?: number;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => DurationOptionDto)
  @ArrayMaxSize(12)
  durationOptions?: DurationOptionDto[];

  @IsOptional()
  @IsString()
  color?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  imageUrls?: string[];

  @IsOptional()
  @IsString()
  @MaxLength(80)
  category?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  resultDuration?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  retouchPriceCOP?: number;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  retouchNote?: string;

  // Cada cuántos días toca volver. Estos SÍ calculan: arman la lista de
  // clientes por atender. null = este servicio no entra en esa lista.
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(3650)
  retouchAfterDays?: number | null;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(3650)
  maintenanceAfterDays?: number | null;

  // SERVICE | PLAN (mensualidad) | PACKAGE (N sesiones) | CLASS (clase con cupo).
  @IsOptional()
  @IsIn(BARBER_SERVICE_KINDS)
  kind?: BarberServiceKind;

  // PLAN/PACKAGE: días de vigencia. null = no vence.
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(3650)
  validityDays?: number | null;

  // PACKAGE (o PLAN con ingresos limitados): sesiones incluidas. null = ilimitado.
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1000)
  sessionsIncluded?: number | null;

  // PLAN: sesiones por mes de plan. null = sin cupo mensual.
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1000)
  sessionsPerMonth?: number | null;

  // PLAN con cupo mensual: true = las sesiones se acumulan entre meses.
  @IsOptional()
  @IsBoolean()
  sessionsAccumulate?: boolean;

  // CLASS: cupo por clase.
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(500)
  capacity?: number;

  @IsOptional()
  @IsUrl({ require_tld: false })
  primaryImageUrl?: string;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @IsBoolean()
  showOnSite?: boolean;

  @IsOptional()
  @IsInt()
  sortOrder?: number;
}
