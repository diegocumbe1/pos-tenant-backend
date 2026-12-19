import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiQuery, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { TenantGuard } from '../../../auth/guards/tenant.guard';
import { CurrentTenant } from '../../../auth/decorators/current-tenant.decorator';
import {
  PlanFeatureGuard,
  RequirePlanFeature,
} from '../../../platform/guards/plan-feature.guard';
import { TenantContext } from '../../../auth/types/tenant-context.interface';
import { KitchenService } from './kitchen.service';
import { MarkItemsServedDto } from './dto/mark-items-served.dto';
import {
  KITCHEN_TICKET_STATUSES,
  UpdateTicketStatusDto,
} from './dto/update-ticket-status.dto';

@ApiTags('Kitchen')
@ApiBearerAuth()
@ApiSecurity('X-Tenant-Id')
@ApiSecurity('X-Branch-Id')
@UseGuards(JwtAuthGuard, TenantGuard, PlanFeatureGuard)
@Controller('restaurant/kitchen/tickets')
export class KitchenController {
  constructor(private readonly kitchenService: KitchenService) {}

  // Solo el tablero pide KDS en el plan. Marcar entregado (abajo) lo usa Mesas
  // también con comandas impresas, así que queda abierto.
  @Get()
  @RequirePlanFeature('kitchenDisplay')
  @ApiQuery({
    name: 'status',
    required: false,
    enum: KITCHEN_TICKET_STATUSES as unknown as string[],
  })
  findAll(
    @CurrentTenant() ctx: TenantContext,
    @Query('status') status?: string,
  ) {
    return this.kitchenService.findTickets(ctx, status);
  }

  /** Entrega parcial: unidades de cada línea que ya están en la mesa. */
  @Patch(':id/served')
  markItemsServed(
    @CurrentTenant() ctx: TenantContext,
    @Param('id') id: string,
    @Body() dto: MarkItemsServedDto,
  ) {
    return this.kitchenService.markItemsServed(ctx, id, dto.items);
  }

  @Patch(':id/status')
  updateStatus(
    @CurrentTenant() ctx: TenantContext,
    @Param('id') id: string,
    @Body() dto: UpdateTicketStatusDto,
  ) {
    return this.kitchenService.updateStatus(ctx, id, dto.status);
  }
}
