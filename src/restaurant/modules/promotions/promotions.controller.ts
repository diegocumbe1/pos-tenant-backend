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
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { TenantGuard } from '../../../auth/guards/tenant.guard';
import { CurrentTenant } from '../../../auth/decorators/current-tenant.decorator';
import { TenantContext } from '../../../auth/types/tenant-context.interface';
import {
  PlanFeatureGuard,
  RequirePlanFeature,
} from '../../../platform/guards/plan-feature.guard';
import { PromotionsService } from './promotions.service';
import { TogglePromotionDto, UpsertPromotionDto } from './dto/promotion.dto';

/**
 * Leer no pide plan: así la pantalla sabe si mostrar el candado. Crear, editar,
 * pausar y borrar sí piden la función `promotions`.
 */
@ApiTags('Promotions')
@ApiBearerAuth()
@ApiSecurity('X-Tenant-Id')
@ApiSecurity('X-Branch-Id')
@UseGuards(JwtAuthGuard, TenantGuard)
@Controller('restaurant/promotions')
export class PromotionsController {
  constructor(private readonly promotions: PromotionsService) {}

  @Get()
  list(@CurrentTenant() ctx: TenantContext) {
    return this.promotions.list(ctx);
  }

  @Post()
  @UseGuards(PlanFeatureGuard)
  @RequirePlanFeature('promotions')
  create(@CurrentTenant() ctx: TenantContext, @Body() dto: UpsertPromotionDto) {
    return this.promotions.create(ctx, dto);
  }

  @Patch(':id')
  @UseGuards(PlanFeatureGuard)
  @RequirePlanFeature('promotions')
  update(
    @CurrentTenant() ctx: TenantContext,
    @Param('id') id: string,
    @Body() dto: UpsertPromotionDto,
  ) {
    return this.promotions.update(ctx, id, dto);
  }

  @Patch(':id/toggle')
  @UseGuards(PlanFeatureGuard)
  @RequirePlanFeature('promotions')
  toggle(
    @CurrentTenant() ctx: TenantContext,
    @Param('id') id: string,
    @Body() dto: TogglePromotionDto,
  ) {
    return this.promotions.toggle(ctx, id, dto);
  }

  @Delete(':id')
  @UseGuards(PlanFeatureGuard)
  @RequirePlanFeature('promotions')
  remove(@CurrentTenant() ctx: TenantContext, @Param('id') id: string) {
    return this.promotions.remove(ctx, id);
  }
}
