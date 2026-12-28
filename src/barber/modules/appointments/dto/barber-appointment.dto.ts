import { PickType } from '@nestjs/mapped-types';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsInt,
  IsOptional,
  IsString,
  Max,
  Min,
  MinLength,
} from 'class-validator';

export class CreateBarberAppointmentDto {
  // Opcional solo para dueño/gerente, y entonces `notes` es obligatoria.
  @IsOptional()
  @IsString()
  customerId?: string;

  @IsString()
  serviceId!: string;

  // Opcional: en modo recursos no se asigna especialista.
  @IsOptional()
  @IsString()
  staffId?: string;

  @IsDateString()
  scheduledAt!: string;

  // Modo recursos: duración del bloque reservado. Si se omite, se usa la
  // duración base del servicio.
  @IsOptional()
  @IsInt()
  @Min(5)
  durationMinutes?: number;

  @IsOptional()
  @IsString()
  notes?: string;

  // Agendar encima de una reserva PENDIENTE de aprobar (con confirmación).
  @IsOptional()
  @IsBoolean()
  allowOverPending?: boolean;
}

/** "Atender ahora": llegó sin cita. La hora la pone el servidor. */
export class AttendNowDto extends PickType(CreateBarberAppointmentDto, [
  'customerId',
  'serviceId',
  'staffId',
  'durationMinutes',
  'notes',
] as const) {}

export class UpdateBarberAppointmentDto {
  @IsOptional()
  @IsString()
  customerId?: string;

  @IsOptional()
  @IsString()
  serviceId?: string;

  @IsOptional()
  @IsString()
  staffId?: string;

  @IsOptional()
  @IsDateString()
  scheduledAt?: string;

  @IsOptional()
  @IsInt()
  @Min(5)
  durationMinutes?: number;

  @IsOptional()
  @IsString()
  status?: string;

  // Cuándo se prestó el servicio, si no fue el día agendado. Solo se usa al
  // completar la cita; después se corrige con el endpoint dedicado, que deja
  // rastro en el histórico. Acepta 'YYYY-MM-DD' o ISO completo.
  @IsOptional()
  @IsDateString()
  servedAt?: string;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsOptional()
  @IsBoolean()
  allowOverPending?: boolean;
}

export class UpdateBarberAppointmentServedAtDto {
  // El día en que realmente se prestó el servicio. 'YYYY-MM-DD' o ISO completo.
  @IsDateString()
  servedAt!: string;

  // Por qué se corrigió. Opcional, pero es lo que hace útil el histórico.
  @IsOptional()
  @IsString()
  @MinLength(2)
  reason?: string;
}

/**
 * Empezar o terminar una cita. Sin `at` es "ahora" (hora del servidor, que es
 * Colombia). Con `at` se registra algo que ya pasó: "empezó hace 10 minutos".
 */
export class AppointmentClockDto {
  @IsOptional()
  @IsDateString()
  at?: string;
}

/**
 * Correr varias citas los mismos minutos: "la anterior se atrasó, todas las de
 * Sergio de hoy van 15 minutos más tarde". La duración no cambia.
 */
export class ShiftBarberAppointmentsDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @IsString({ each: true })
  ids!: string[];

  // Positivo = más tarde. Entre -4 h y +4 h: más que eso no es "se corrió".
  @IsInt()
  @Min(-240)
  @Max(240)
  minutes!: number;

  @IsOptional()
  @IsBoolean()
  allowOverPending?: boolean;
}

export class CancelBarberAppointmentDto {
  @IsOptional()
  @IsString()
  @MinLength(2)
  reason?: string;
}

export class RejectBarberAppointmentDto {
  // Motivo del rechazo: queda en el histórico para saber por qué se rechazó.
  @IsString()
  @MinLength(2)
  reason!: string;
}
