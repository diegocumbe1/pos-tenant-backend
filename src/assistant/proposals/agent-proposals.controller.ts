import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { CurrentTenant } from '../../auth/decorators/current-tenant.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PasswordSetGuard } from '../../auth/guards/password-set.guard';
import { TenantGuard } from '../../auth/guards/tenant.guard';
import { TenantContext } from '../../auth/types/tenant-context.interface';
import { AgentProposalsService } from './agent-proposals.service';

/**
 * Borradores de WhatsApp que pasan del tope: se revisan y confirman en la app.
 *
 * Sin `@RequirePermissions` porque el permiso depende de la operación (gasto,
 * venta…): lo exige el servicio al confirmar, igual que por WhatsApp.
 */
@ApiTags('assistant')
@ApiBearerAuth()
@ApiSecurity('X-Tenant-Id')
@UseGuards(JwtAuthGuard, PasswordSetGuard, TenantGuard)
@Controller('assistant/proposals')
export class AgentProposalsController {
  constructor(private readonly proposals: AgentProposalsService) {}

  @Get(':id')
  view(@CurrentTenant() ctx: TenantContext, @Param('id') id: string) {
    return this.proposals.viewInApp(ctx, id);
  }

  @Post(':id/confirm')
  @HttpCode(HttpStatus.OK)
  confirm(@CurrentTenant() ctx: TenantContext, @Param('id') id: string) {
    return this.proposals.confirmInApp(ctx, id);
  }

  @Post(':id/reject')
  @HttpCode(HttpStatus.OK)
  reject(@CurrentTenant() ctx: TenantContext, @Param('id') id: string) {
    return this.proposals.rejectInApp(ctx, id);
  }
}
