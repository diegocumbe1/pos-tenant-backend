import { Module } from '@nestjs/common';
import { NotificationsModule } from '../notifications/notifications.module';
import { PlatformMessagingModule } from '../platform-messaging/platform-messaging.module';
import { PlatformModule } from '../platform/platform.module';
import { PaymentProofsController } from './payment-proofs.controller';
import { PaymentProofsService } from './payment-proofs.service';

/**
 * Comprobantes de pago por WhatsApp. Módulo aparte porque necesita a la vez el
 * registro de pagos (PlatformModule) y la mensajería (PlatformMessagingModule),
 * y ninguno de los dos puede importar al otro sin crear un ciclo.
 */
@Module({
  imports: [PlatformModule, PlatformMessagingModule, NotificationsModule],
  controllers: [PaymentProofsController],
  providers: [PaymentProofsService],
})
export class PaymentProofsModule {}
