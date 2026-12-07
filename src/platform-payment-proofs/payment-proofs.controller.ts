import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AuthenticatedUser } from '../auth/types/tenant-context.interface';
import { PlatformActor } from '../platform/decorators/platform-actor.decorator';
import { PlatformAdminGuard } from '../platform/guards/platform-admin.guard';
import { ConfirmPaymentProofDto } from './payment-proofs.dto';
import { PaymentProofsService } from './payment-proofs.service';

@ApiTags('Platform')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PlatformAdminGuard)
@Controller('platform/payment-proofs')
export class PaymentProofsController {
  constructor(private readonly proofs: PaymentProofsService) {}

  @Get()
  @ApiOperation({ summary: 'Comprobantes recibidos por WhatsApp (pendientes por defecto)' })
  list(@Query('status') status?: string) {
    return this.proofs.list(status === 'all' ? 'all' : 'pending');
  }

  @Post(':id/confirm')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Registra el pago y envía la confirmación por WhatsApp' })
  confirm(
    @Param('id') id: string,
    @Body() dto: ConfirmPaymentProofDto,
    @PlatformActor() actor: AuthenticatedUser,
  ) {
    return this.proofs.confirm(id, dto, actor.id);
  }

  @Post(':id/dismiss')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Descarta el comprobante (no era un pago)' })
  dismiss(@Param('id') id: string, @PlatformActor() actor: AuthenticatedUser) {
    return this.proofs.dismiss(id, actor.id);
  }
}
