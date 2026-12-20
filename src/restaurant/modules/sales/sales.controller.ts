import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiQuery, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PasswordSetGuard } from '../../../auth/guards/password-set.guard';
import { TenantGuard } from '../../../auth/guards/tenant.guard';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { RequirePermissions } from '../../../auth/decorators/require-permissions.decorator';
import { CurrentTenant } from '../../../auth/decorators/current-tenant.decorator';
import { TenantContext } from '../../../auth/types/tenant-context.interface';
import { SalesService } from './sales.service';
import { CreateClaimDto } from './dto/create-claim.dto';
import { MoveSaleDayDto } from './dto/move-sale-day.dto';

@ApiTags('Sales')
@ApiBearerAuth()
@ApiSecurity('X-Tenant-Id')
@ApiSecurity('X-Branch-Id')
@UseGuards(JwtAuthGuard, PasswordSetGuard, TenantGuard, PermissionsGuard)
@Controller('restaurant/sales')
export class SalesController {
  constructor(private readonly salesService: SalesService) {}

  @Get()
  @RequirePermissions('restaurant:sales:read')
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'to', required: false })
  @ApiQuery({ name: 'terminalId', required: false })
  list(
    @CurrentTenant() ctx: TenantContext,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('terminalId') terminalId?: string,
  ) {
    return this.salesService.list(ctx, from, to, terminalId);
  }

  @Get('daily')
  @RequirePermissions('restaurant:sales:read')
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'to', required: false })
  daily(
    @CurrentTenant() ctx: TenantContext,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.salesService.daily(ctx, from, to);
  }

  /** Ranking por mesero. Solo el dueño (el servicio lo valida). Va antes de ':id'. */
  @Get('waiters')
  @RequirePermissions('restaurant:sales:read')
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'to', required: false })
  waiters(
    @CurrentTenant() ctx: TenantContext,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.salesService.waiterRanking(ctx, from, to);
  }

  /** Notas escritas al cobrar (cierre de caja). Va antes de ':id'. */
  @Get('payment-notes')
  @RequirePermissions('restaurant:sales:read')
  @ApiQuery({ name: 'after', required: false })
  @ApiQuery({ name: 'until', required: false })
  paymentNotes(
    @CurrentTenant() ctx: TenantContext,
    @Query('after') after?: string,
    @Query('until') until?: string,
  ) {
    return this.salesService.paymentNotes(ctx, after, until);
  }

  @Get(':id')
  @RequirePermissions('restaurant:sales:read')
  findOne(@CurrentTenant() ctx: TenantContext, @Param('id') id: string) {
    return this.salesService.findOne(ctx, id);
  }

  /** Contar la venta en otro día. Solo el dueño (el servicio lo valida). */
  @Patch(':id/day')
  @RequirePermissions('restaurant:sales:read')
  moveDay(
    @CurrentTenant() ctx: TenantContext,
    @Param('id') id: string,
    @Body() dto: MoveSaleDayDto,
  ) {
    return this.salesService.moveDay(ctx, id, dto.day);
  }
}

/** Reclamos: sirven durante el servicio y sobre venta cerrada (por orderId). */
@ApiTags('Order Claims')
@ApiBearerAuth()
@ApiSecurity('X-Tenant-Id')
@ApiSecurity('X-Branch-Id')
@UseGuards(JwtAuthGuard, PasswordSetGuard, TenantGuard, PermissionsGuard)
@Controller('restaurant/orders')
export class OrderClaimsController {
  constructor(private readonly salesService: SalesService) {}

  @Post(':id/claims')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('restaurant:claims:create')
  addClaim(
    @CurrentTenant() ctx: TenantContext,
    @Param('id') id: string,
    @Body() dto: CreateClaimDto,
  ) {
    return this.salesService.addClaim(ctx, id, dto);
  }
}
