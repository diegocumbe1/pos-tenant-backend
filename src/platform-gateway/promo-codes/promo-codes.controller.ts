import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { AuthenticatedUser } from '../../auth/types/tenant-context.interface';
import { PlatformActor } from '../../platform/decorators/platform-actor.decorator';
import { PlatformAdminGuard } from '../../platform/guards/platform-admin.guard';
import { ChargesService } from '../services/charges.service';
import { CreatePromoCodeDto, UpdatePromoCodeDto } from './promo-codes.dto';
import { PromoCodesService } from './promo-codes.service';

/** Códigos de descuento de campaña. Solo super-admin. */
@ApiTags('Platform Promo Codes')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PlatformAdminGuard)
@Controller('platform')
export class PromoCodesController {
  constructor(
    private readonly promos: PromoCodesService,
    private readonly charges: ChargesService,
  ) {}

  @Get('promo-codes')
  @ApiOperation({ summary: 'Códigos con sus usos y lo que se dejó de cobrar' })
  list() {
    return this.promos.list();
  }

  @Post('promo-codes')
  create(
    @Body() dto: CreatePromoCodeDto,
    @PlatformActor() actor: AuthenticatedUser,
  ) {
    return this.promos.create(dto, actor.id);
  }

  @Patch('promo-codes/:id')
  @ApiOperation({ summary: 'Pausar/activar, vigencia, tope y textos' })
  update(@Param('id') id: string, @Body() dto: UpdatePromoCodeDto) {
    return this.promos.update(id, dto);
  }

  @Get('promo-codes/:id/redemptions')
  redemptions(@Param('id') id: string) {
    return this.promos.redemptions(id);
  }

  @Get('tenants/:id/promo-check')
  @ApiOperation({
    summary: 'Vista previa: ¿aplica el código a esta cuenta y cuánto queda?',
  })
  @ApiQuery({ name: 'code', required: true, example: 'ALEX60' })
  @ApiQuery({ name: 'termMonths', required: false, example: 1 })
  async check(
    @Param('id') tenantId: string,
    @Query('code') code: string,
    @Query('termMonths') termMonths?: string,
  ) {
    // `evaluation` es interno (trae la fila completa del código): no sale.
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { evaluation, ...preview } = await this.charges.previewPromo(
      tenantId,
      code ?? '',
      Number(termMonths) || 1,
    );
    return preview;
  }
}
