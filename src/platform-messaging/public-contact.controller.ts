import { Controller, Get, Header } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { MessagingSettingsService } from './services/messaging-settings.service';

/**
 * Contacto comercial de Lynko, público (sin auth).
 *
 * Lo leen los candados de plan ("Escribir por WhatsApp") para no llevar el
 * número escrito en el código: se cambia en la consola → Mensajería.
 */
@ApiTags('PublicContact')
@Controller('public/contact')
export class PublicContactController {
  constructor(private readonly settings: MessagingSettingsService) {}

  @Get()
  @Header('Cache-Control', 'public, max-age=300')
  @ApiOperation({ summary: 'Lynko sales WhatsApp (public)' })
  get() {
    return this.settings.publicContact();
  }
}
