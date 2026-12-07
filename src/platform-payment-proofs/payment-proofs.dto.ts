import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsInt, IsOptional, Matches, Min } from 'class-validator';

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Todo es opcional: sin cambios se registra el pago sugerido tal cual. */
export class ConfirmPaymentProofDto {
  @ApiPropertyOptional({ example: 92000, description: 'Monto recibido (COP)' })
  @IsOptional()
  @IsInt()
  @Min(1)
  amount?: number;

  @ApiPropertyOptional({ example: '2026-12-10' })
  @IsOptional()
  @Matches(DAY)
  periodStart?: string;

  @ApiPropertyOptional({ example: '2027-01-10' })
  @IsOptional()
  @Matches(DAY)
  periodEnd?: string;

  @ApiPropertyOptional({
    default: true,
    description: 'Envía la confirmación "Pago recibido" por WhatsApp',
  })
  @IsOptional()
  @IsBoolean()
  sendReceipt?: boolean;
}
