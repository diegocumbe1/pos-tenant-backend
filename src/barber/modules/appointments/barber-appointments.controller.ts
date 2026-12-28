import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { CurrentTenant } from '../../../auth/decorators/current-tenant.decorator';
import { RequirePermissions } from '../../../auth/decorators/require-permissions.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { NotTrainerGuard } from '../../../auth/guards/not-trainer.guard';
import { PasswordSetGuard } from '../../../auth/guards/password-set.guard';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { TenantGuard } from '../../../auth/guards/tenant.guard';
import { TenantContext } from '../../../auth/types/tenant-context.interface';
import { BarberAppointmentsService } from './barber-appointments.service';
import { BarberAppointmentClockService } from './barber-appointment-clock.service';
import {
  AppointmentClockDto,
  AttendNowDto,
  CancelBarberAppointmentDto,
  CreateBarberAppointmentDto,
  RejectBarberAppointmentDto,
  ShiftBarberAppointmentsDto,
  UpdateBarberAppointmentDto,
  UpdateBarberAppointmentServedAtDto,
} from './dto/barber-appointment.dto';

@ApiTags('Barber')
@ApiBearerAuth()
@ApiSecurity('X-Tenant-Id')
@ApiSecurity('X-Branch-Id')
@UseGuards(
  JwtAuthGuard,
  PasswordSetGuard,
  TenantGuard,
  NotTrainerGuard,
  PermissionsGuard,
)
@Controller('barber/appointments')
export class BarberAppointmentsController {
  constructor(
    private readonly appointmentsService: BarberAppointmentsService,
    private readonly clock: BarberAppointmentClockService,
  ) {}

  @Get()
  @RequirePermissions('barber:appointments:read')
  list(@CurrentTenant() ctx: TenantContext) {
    return this.appointmentsService.listAppointments(ctx);
  }

  @Post()
  @RequirePermissions('barber:appointments:write')
  create(
    @CurrentTenant() ctx: TenantContext,
    @Body() dto: CreateBarberAppointmentDto,
  ) {
    return this.appointmentsService.createAppointment(ctx, dto);
  }

  /** Cuánto duran de verdad los servicios y qué tan puntual empieza cada quien. */
  @Get('real-times')
  @RequirePermissions('barber:appointments:read')
  realTimes(@CurrentTenant() ctx: TenantContext) {
    return this.clock.realTimes(ctx);
  }

  /** Llegó sin cita: se crea ya en curso, a la hora del servidor. */
  @Post('now')
  @RequirePermissions('barber:appointments:write')
  attendNow(@CurrentTenant() ctx: TenantContext, @Body() dto: AttendNowDto) {
    return this.clock.attendNow(ctx, dto);
  }

  // La agenda sigue la hora real. Con permiso de lectura: el especialista
  // puede empezar, terminar y correr SUS citas; con escritura, cualquiera (el
  // servicio lo decide). Antes de ':id' para que 'shift' no se lea como id.
  @Post('shift')
  @RequirePermissions('barber:appointments:read')
  shift(
    @CurrentTenant() ctx: TenantContext,
    @Body() dto: ShiftBarberAppointmentsDto,
  ) {
    return this.clock.shift(ctx, dto);
  }

  @Post(':id/start')
  @RequirePermissions('barber:appointments:read')
  start(
    @CurrentTenant() ctx: TenantContext,
    @Param('id') id: string,
    @Body() dto: AppointmentClockDto,
  ) {
    return this.clock.start(ctx, id, dto);
  }

  /** Se tocó Empezar o Terminar por error: vuelve a como estaba. */
  @Post(':id/clock/undo')
  @RequirePermissions('barber:appointments:read')
  undo(@CurrentTenant() ctx: TenantContext, @Param('id') id: string) {
    return this.clock.undo(ctx, id);
  }

  @Post(':id/finish')
  @RequirePermissions('barber:appointments:read')
  finish(
    @CurrentTenant() ctx: TenantContext,
    @Param('id') id: string,
    @Body() dto: AppointmentClockDto,
  ) {
    return this.clock.finish(ctx, id, dto);
  }

  @Patch(':id')
  @RequirePermissions('barber:appointments:write')
  update(
    @CurrentTenant() ctx: TenantContext,
    @Param('id') id: string,
    @Body() dto: UpdateBarberAppointmentDto,
  ) {
    return this.appointmentsService.updateAppointment(ctx, id, dto);
  }

  // Corrige el día en que se prestó el servicio ("lo registré hoy pero fue hace
  // ocho días"). Deja rastro en el histórico de la cita.
  @Patch(':id/served-at')
  @RequirePermissions('barber:appointments:write')
  updateServedAt(
    @CurrentTenant() ctx: TenantContext,
    @Param('id') id: string,
    @Body() dto: UpdateBarberAppointmentServedAtDto,
  ) {
    return this.appointmentsService.updateServedAt(ctx, id, dto);
  }

  // Histórico auditable: quién cambió qué y cuándo.
  @Get(':id/events')
  @RequirePermissions('barber:appointments:read')
  events(@CurrentTenant() ctx: TenantContext, @Param('id') id: string) {
    return this.appointmentsService.listEvents(ctx, id);
  }

  @Patch(':id/cancel')
  @RequirePermissions('barber:appointments:write')
  cancel(
    @CurrentTenant() ctx: TenantContext,
    @Param('id') id: string,
    @Body() dto: CancelBarberAppointmentDto,
  ) {
    return this.appointmentsService.cancelAppointment(ctx, id, dto);
  }

  @Patch(':id/approve')
  @RequirePermissions('barber:appointments:write')
  approve(@CurrentTenant() ctx: TenantContext, @Param('id') id: string) {
    return this.appointmentsService.approveAppointment(ctx, id);
  }

  @Patch(':id/reject')
  @RequirePermissions('barber:appointments:write')
  reject(
    @CurrentTenant() ctx: TenantContext,
    @Param('id') id: string,
    @Body() dto: RejectBarberAppointmentDto,
  ) {
    return this.appointmentsService.rejectAppointment(ctx, id, dto.reason);
  }

  @Delete(':id')
  @RequirePermissions('barber:appointments:write')
  remove(@CurrentTenant() ctx: TenantContext, @Param('id') id: string) {
    return this.appointmentsService.deleteAppointment(ctx, id);
  }
}
