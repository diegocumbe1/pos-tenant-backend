import { Module } from '@nestjs/common';
import { BarberSharedModule } from '../../shared/barber-shared.module';
import { BarberAppointmentsController } from './barber-appointments.controller';
import { BarberAppointmentsService } from './barber-appointments.service';
import { BarberAppointmentClockService } from './barber-appointment-clock.service';

@Module({
  imports: [BarberSharedModule],
  controllers: [BarberAppointmentsController],
  providers: [BarberAppointmentsService, BarberAppointmentClockService],
  exports: [BarberAppointmentsService, BarberAppointmentClockService],
})
export class BarberAppointmentsModule {}
