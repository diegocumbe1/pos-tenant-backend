import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { PrismaModule } from './prisma/prisma.module';
import { SupabaseModule } from './supabase/supabase.module';
import { AuthModule } from './auth/auth.module';
import { AdminModule } from './admin/admin.module';
import { TenantAdminModule } from './tenant-admin/tenant-admin.module';
import { RestaurantModule } from './restaurant/restaurant.module';
import { RealtimeModule } from './realtime/realtime.module';
import { FinanceModule } from './finance/finance.module';
import { WhatsAppModule } from './whatsapp/whatsapp.module';
import { AssetsModule } from './assets/assets.module';
import { BarberModule } from './barber/barber.module';
import { RetailModule } from './retail/retail.module';
import { NotificationsModule } from './notifications/notifications.module';
import { PlatformModule } from './platform/platform.module';
import { CatalogModule } from './catalog/catalog.module';
import { PlatformMessagingModule } from './platform-messaging/platform-messaging.module';
import { PlatformGatewayModule } from './platform-gateway/platform-gateway.module';
import { PaymentProofsModule } from './platform-payment-proofs/payment-proofs.module';
import { StaffCompensationModule } from './staff-compensation/staff-compensation.module';
import { LoggingInterceptor } from './monitoring/logging.interceptor';
import { RequestMetricsMiddleware } from './monitoring/request-metrics.middleware';
import { AlexaModule } from './integrations/alexa/alexa.module';
import { QrModule } from './qr/qr.module';
import { AssistantModule } from './assistant/assistant.module';
import { DemoModule } from './demo/demo.module';

@Module({
  imports: [
    // `.env.local` primero: en desarrollo apunta la base a la réplica de Docker
    // sin tocar `.env`, donde siguen las credenciales de producción. En el deploy
    // no existe `.env.local` (está en .gitignore) y manda el entorno de Railway.
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: ['.env.local', '.env'],
    }),
    EventEmitterModule.forRoot(),
    PrismaModule,
    SupabaseModule,
    AuthModule,
    AdminModule,
    DemoModule,
    TenantAdminModule,
    RestaurantModule,
    RealtimeModule,
    FinanceModule,
    WhatsAppModule,
    AssetsModule,
    BarberModule,
    RetailModule,
    NotificationsModule,
    PlatformModule,
    CatalogModule,
    QrModule,
    PlatformMessagingModule,
    PlatformGatewayModule,
    PaymentProofsModule,
    StaffCompensationModule,
    AlexaModule,
    // Explícito aunque Alexa ya lo arrastre: el agente de WhatsApp escucha
    // eventos desde este módulo, y su listener tiene que registrarse aunque
    // mañana Alexa deje de existir.
    AssistantModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    RequestMetricsMiddleware,
    { provide: APP_INTERCEPTOR, useClass: LoggingInterceptor },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    // `{*path}` y no `*`: Express 5 (Nest 11) usa path-to-regexp v8, que ya no
    // acepta comodines sin nombre. Las llaves lo hacen opcional, así que sigue
    // cubriendo la raíz del prefijo (`/api/v1`) además de todo lo que cuelga.
    consumer.apply(RequestMetricsMiddleware).forRoutes('{*path}');
  }
}
