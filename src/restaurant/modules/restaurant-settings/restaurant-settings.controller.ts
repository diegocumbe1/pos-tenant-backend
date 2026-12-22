import { Body, Controller, Get, Patch, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { IsBoolean } from 'class-validator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { TenantGuard } from '../../../auth/guards/tenant.guard';
import { CurrentTenant } from '../../../auth/decorators/current-tenant.decorator';
import { TenantContext } from '../../../auth/types/tenant-context.interface';
import { RestaurantSettingsService } from './restaurant-settings.service';

class UpdateRestaurantSettingsDto {
  @IsBoolean()
  manualDiscountEnabled: boolean;
}

@ApiTags('Restaurant settings')
@ApiBearerAuth()
@ApiSecurity('X-Tenant-Id')
@UseGuards(JwtAuthGuard, TenantGuard)
@Controller('restaurant/settings')
export class RestaurantSettingsController {
  constructor(private readonly settings: RestaurantSettingsService) {}

  @Get()
  get(@CurrentTenant() ctx: TenantContext) {
    return this.settings.get(ctx);
  }

  @Patch()
  update(
    @CurrentTenant() ctx: TenantContext,
    @Body() dto: UpdateRestaurantSettingsDto,
  ) {
    return this.settings.update(ctx, dto);
  }
}
