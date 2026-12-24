import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { CurrentTenant } from '../../../auth/decorators/current-tenant.decorator';
import { RequirePermissions } from '../../../auth/decorators/require-permissions.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PasswordSetGuard } from '../../../auth/guards/password-set.guard';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { TenantGuard } from '../../../auth/guards/tenant.guard';
import { TenantContext } from '../../../auth/types/tenant-context.interface';
import { ApplyCommissionsDto } from './dto/retail-commission.dto';
import { RetailCommissionsService } from './retail-commissions.service';

/** Aplicar o quitar una ganancia cambia ventas ya hechas: pide el permiso de corregirlas. */
@ApiTags('Retail')
@ApiBearerAuth()
@ApiSecurity('X-Tenant-Id')
@ApiSecurity('X-Branch-Id')
@UseGuards(JwtAuthGuard, PasswordSetGuard, TenantGuard, PermissionsGuard)
@Controller('retail/commissions')
export class RetailCommissionsController {
  constructor(private readonly commissions: RetailCommissionsService) {}

  @Get('customers/:customerId')
  @RequirePermissions('retail:sales:read')
  overview(
    @CurrentTenant() ctx: TenantContext,
    @Param('customerId') customerId: string,
  ) {
    return this.commissions.overview(ctx, customerId);
  }

  @Post('customers/:customerId/apply')
  @RequirePermissions('retail:sales:void')
  apply(
    @CurrentTenant() ctx: TenantContext,
    @Param('customerId') customerId: string,
    @Body() dto: ApplyCommissionsDto,
  ) {
    return this.commissions.apply(ctx, customerId, dto);
  }

  @Post('customers/:customerId/discount')
  @RequirePermissions('retail:sales:void')
  discount(
    @CurrentTenant() ctx: TenantContext,
    @Param('customerId') customerId: string,
  ) {
    return this.commissions.discountPending(ctx, customerId);
  }

  @Delete('sales/:saleId')
  @RequirePermissions('retail:sales:void')
  remove(@CurrentTenant() ctx: TenantContext, @Param('saleId') saleId: string) {
    return this.commissions.remove(ctx, saleId);
  }
}
