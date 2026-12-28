import { BarberAppointmentsModule } from '../barber/modules/appointments/barber-appointments.module';
import { AssistantTelemetryModule } from './telemetry/telemetry.module';
import { forwardRef, Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { FinanceModule } from '../finance/finance.module';
import { PlatformModule } from '../platform/platform.module';
import { RetailCatalogModule } from '../retail/modules/catalog/retail-catalog.module';
import { RetailCustomersModule } from '../retail/modules/customers/retail-customers.module';
import { RetailInventoryModule } from '../retail/modules/inventory/retail-inventory.module';
import { RetailPurchasesModule } from '../retail/modules/purchases/retail-purchases.module';
import { RetailSalesModule } from '../retail/modules/sales/retail-sales.module';
import { PlatformMessagingModule } from '../platform-messaging/platform-messaging.module';
import { WhatsAppModule } from '../whatsapp/whatsapp.module';
import { AssistantScopeService } from './assistant-scope.service';
import { AssistantService } from './assistant.service';
import { LynkoAgentService } from './agent/lynko-agent.service';
import { PlatformAdminGuard } from '../platform/guards/platform-admin.guard';
import { WhatsAppAgentController } from './channels/whatsapp-agent.controller';
import { WhatsAppInboundService } from './channels/whatsapp-inbound.service';
import { ConversationService } from './conversation/conversation.service';
import { IdentityResolverService } from './identity/identity-resolver.service';
import { IntentResolverService } from './intents/intent-resolver.service';
import { AgentProposalsController } from './proposals/agent-proposals.controller';
import { AgentProposalsService } from './proposals/agent-proposals.service';
import { ClaudeAskService } from './llm/claude-ask.service';
import { AppointmentClockFlow } from './proposals/appointment-clock.flow';
import { ExpenseFlow } from './proposals/expense.flow';
import { RetailSaleFlow } from './proposals/retail-sale.flow';

@Module({
  imports: [
    AssistantTelemetryModule,
    forwardRef(() => PlatformModule),
    RetailSalesModule,
    RetailInventoryModule,
    RetailCatalogModule,
    // Para registrar ventas por WhatsApp: el cliente se resuelve contra los reales.
    RetailCustomersModule,
    RetailPurchasesModule,
    // Para empezar, terminar y correr citas por WhatsApp.
    BarberAppointmentsModule,
    // Para la capacidad de gastos. Ver `AssistantService.expenses`.
    FinanceModule,
    AuthModule,
    // Solo para el motor de sesión: el agente escucha sus eventos y responde
    // por el mismo cliente. La dependencia va en este sentido a propósito —
    // WhatsApp no sabe que el agente existe.
    WhatsAppModule,
    // Para el interruptor del agente, que vive con el resto de la mensajería de
    // plataforma y se maneja desde el backoffice.
    PlatformMessagingModule,
  ],
  controllers: [WhatsAppAgentController, AgentProposalsController],
  providers: [
    // Sin dependencias propias: se declara aquí para que el controlador del
    // agente pueda usarlo sin importar PlatformModule solo por el guard.
    PlatformAdminGuard,
    AssistantService,
    AssistantScopeService,
    IdentityResolverService,
    ConversationService,
    IntentResolverService,
    ExpenseFlow,
    RetailSaleFlow,
    AppointmentClockFlow,
    AgentProposalsService,
    LynkoAgentService,
    WhatsAppInboundService,
    // Comodín con LLM. Apagado salvo ASSISTANT_LLM_ENABLED=true.
    ClaudeAskService,
  ],
  exports: [
    AssistantService,
    AssistantScopeService,
    LynkoAgentService,
    ClaudeAskService,
    AssistantTelemetryModule,
  ],
})
export class AssistantModule {}
