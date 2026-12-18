import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsIn,
  IsISO8601,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
  ValidateIf,
} from 'class-validator';

export const SUPPORT_CASE_TYPES = [
  'incident',
  'question',
  'request',
  'training',
  'follow_up',
] as const;
export const SUPPORT_CASE_CHANNELS = [
  'whatsapp',
  'call',
  'email',
  'onsite',
  'in_app',
] as const;
export const SUPPORT_CASE_STATUSES = [
  'OPEN',
  'IN_PROGRESS',
  'RESOLVED',
] as const;
export const SUPPORT_CASE_PRIORITIES = [
  'low',
  'normal',
  'high',
  'urgent',
] as const;
export const SUPPORT_CASE_AREAS = [
  'inventory',
  'pos',
  'finance',
  'printing',
  'agenda',
  'retail',
  'billing',
  'access',
  'other',
] as const;
export const SUPPORT_CASE_ROOT_CAUSES = [
  'bug',
  'configuration',
  'usage',
  'data',
  'feature_request',
  'other',
] as const;

const LONG_TEXT = 8000;

/** Campos de texto largo: '' o null los borra al editar. */
class SupportCaseFields {
  @ApiPropertyOptional({ enum: SUPPORT_CASE_TYPES })
  @IsOptional()
  @IsIn(SUPPORT_CASE_TYPES)
  type?: string;

  @ApiPropertyOptional({ enum: SUPPORT_CASE_CHANNELS })
  @IsOptional()
  @IsIn(SUPPORT_CASE_CHANNELS)
  channel?: string;

  @ApiPropertyOptional({ enum: SUPPORT_CASE_STATUSES })
  @IsOptional()
  @IsIn(SUPPORT_CASE_STATUSES)
  status?: string;

  @ApiPropertyOptional({ enum: SUPPORT_CASE_PRIORITIES })
  @IsOptional()
  @IsIn(SUPPORT_CASE_PRIORITIES)
  priority?: string;

  @ApiPropertyOptional({ enum: SUPPORT_CASE_AREAS, nullable: true })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsIn(SUPPORT_CASE_AREAS)
  area?: string | null;

  @ApiPropertyOptional({ enum: SUPPORT_CASE_ROOT_CAUSES, nullable: true })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsIn(SUPPORT_CASE_ROOT_CAUSES)
  rootCause?: string | null;

  @ApiPropertyOptional({ example: 'Lisdreth' })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString()
  @MaxLength(120)
  reportedBy?: string | null;

  @ApiPropertyOptional({ description: 'Cuándo lo reportó el cliente (ISO)' })
  @IsOptional()
  @IsISO8601()
  reportedAt?: string;

  @ApiPropertyOptional({ description: 'Lo que reportó el cliente' })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString()
  @MaxLength(LONG_TEXT)
  summary?: string | null;

  @ApiPropertyOptional({ description: 'La causa encontrada' })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString()
  @MaxLength(LONG_TEXT)
  diagnosis?: string | null;

  @ApiPropertyOptional({ description: 'Qué se hizo' })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString()
  @MaxLength(LONG_TEXT)
  resolution?: string | null;

  @ApiPropertyOptional({ description: 'Lo que se le respondió al cliente' })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString()
  @MaxLength(LONG_TEXT)
  clientResponse?: string | null;

  @ApiPropertyOptional({
    description: 'Cuándo quedó resuelto (ISO). Si se omite al resolver, ahora.',
    nullable: true,
  })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsISO8601()
  resolvedAt?: string | null;

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsISO8601()
  nextFollowUpAt?: string | null;
}

export class CreateSupportCaseDto extends SupportCaseFields {
  @ApiProperty({ example: 'Inventario no descuenta algunas ventas' })
  @IsString()
  @MinLength(3)
  @MaxLength(160)
  title!: string;
}

export class UpdateSupportCaseDto extends SupportCaseFields {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MinLength(3)
  @MaxLength(160)
  title?: string;
}

export class CreateSupportCaseNoteDto {
  @ApiProperty({ example: 'Desplegado el arreglo a las 11:38' })
  @IsString()
  @MinLength(1)
  @MaxLength(LONG_TEXT)
  body!: string;
}
