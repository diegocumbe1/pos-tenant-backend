import { Logger, Module, OnApplicationBootstrap } from '@nestjs/common';
import { PlatformModule } from '../platform/platform.module';
import { GroupChargesController } from './group-charges.controller';
import { PlatformGatewayController } from './platform-gateway.controller';
import { PublicChargesController } from './public-charges.controller';
import { WompiWebhookController } from './wompi-webhook.controller';
import { ChargesService } from './services/charges.service';
import { FeeRatesService } from './services/fee-rates.service';
import { GatewaySettingsService } from './services/gateway-settings.service';
import { GroupChargesService } from './services/group-charges.service';
import { WompiClient } from './services/wompi.client';
import { PromoCodesController } from './promo-codes/promo-codes.controller';
import { PromoCodesService } from './promo-codes/promo-codes.service';

@Module({
  // PlatformModule trae PlatformService: la conciliación reutiliza su
  // `createPayment` en vez de duplicar el registro del pago y la extensión del
  // periodo, que ya llevan su propia auditoría.
  imports: [PlatformModule],
  controllers: [
    PlatformGatewayController,
    GroupChargesController,
    PublicChargesController,
    WompiWebhookController,
    PromoCodesController,
  ],
  providers: [
    GatewaySettingsService,
    WompiClient,
    ChargesService,
    GroupChargesService,
    FeeRatesService,
    PromoCodesService,
  ],
  exports: [
    GatewaySettingsService,
    WompiClient,
    ChargesService,
    FeeRatesService,
  ],
})
export class PlatformGatewayModule implements OnApplicationBootstrap {
  private readonly logger = new Logger(PlatformGatewayModule.name);

  constructor(private readonly rates: FeeRatesService) {}

  /** Siembra las tarifas publicadas si faltan. No pisa lo que el admin editó. */
  async onApplicationBootstrap() {
    try {
      const created = await this.rates.seedMissing();
      if (created > 0) {
        this.logger.log(`Tarifas de pasarela sembradas: ${created}`);
      }
    } catch (err) {
      // Que no tumbe el arranque: sin filas se usan los valores de fábrica.
      this.logger.warn(
        `No se pudieron sembrar las tarifas: ${(err as Error).message}`,
      );
    }
  }
}
