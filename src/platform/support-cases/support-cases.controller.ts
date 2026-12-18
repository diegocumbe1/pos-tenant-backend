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
import {
  ApiBearerAuth,
  ApiOperation,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { AuthenticatedUser } from '../../auth/types/tenant-context.interface';
import { PlatformActor } from '../decorators/platform-actor.decorator';
import { PlatformAdminGuard } from '../guards/platform-admin.guard';
import {
  CreateSupportCaseDto,
  CreateSupportCaseNoteDto,
  UpdateSupportCaseDto,
} from './support-cases.dto';
import { SupportCasesService } from './support-cases.service';

/** Historial de soporte por negocio. Solo super-admin. */
@ApiTags('Platform Support')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PlatformAdminGuard)
@Controller('platform')
export class SupportCasesController {
  constructor(private readonly cases: SupportCasesService) {}

  @Get('tenants/:id/support-cases')
  @ApiOperation({ summary: 'Casos de soporte del negocio, con sus notas' })
  listForTenant(@Param('id') tenantId: string) {
    return this.cases.listForTenant(tenantId);
  }

  @Post('tenants/:id/support-cases')
  @HttpCode(HttpStatus.CREATED)
  create(
    @Param('id') tenantId: string,
    @Body() dto: CreateSupportCaseDto,
    @PlatformActor() actor: AuthenticatedUser,
  ) {
    return this.cases.create(tenantId, dto, actor);
  }

  @Get('support-cases')
  @ApiOperation({ summary: 'Todos los casos, para ver qué falla más' })
  @ApiQuery({ name: 'status', required: false })
  @ApiQuery({ name: 'area', required: false })
  @ApiQuery({ name: 'rootCause', required: false })
  listAll(
    @Query('status') status?: string,
    @Query('area') area?: string,
    @Query('rootCause') rootCause?: string,
  ) {
    return this.cases.listAll({ status, area, rootCause });
  }

  @Patch('support-cases/:id')
  update(
    @Param('id') id: string,
    @Body() dto: UpdateSupportCaseDto,
    @PlatformActor() actor: AuthenticatedUser,
  ) {
    return this.cases.update(id, dto, actor);
  }

  @Post('support-cases/:id/notes')
  @HttpCode(HttpStatus.CREATED)
  addNote(
    @Param('id') id: string,
    @Body() dto: CreateSupportCaseNoteDto,
    @PlatformActor() actor: AuthenticatedUser,
  ) {
    return this.cases.addNote(id, dto, actor);
  }
}
