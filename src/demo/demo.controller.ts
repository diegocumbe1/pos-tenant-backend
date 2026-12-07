import { Body, Controller, Get, HttpCode, Post, Req } from '@nestjs/common';
import { Request } from 'express';
import { isDemoSandboxEnabled } from './demo-auth';
import { DemoSandboxService } from './demo-sandbox.service';

/** IP real del visitante detrás del proxy (Render/Vercel mandan x-forwarded-for). */
function clientIp(req: Request): string {
  const fwd = req.headers['x-forwarded-for'];
  const first = (Array.isArray(fwd) ? fwd[0] : fwd)?.split(',')[0]?.trim();
  return first || req.ip || 'unknown';
}

/**
 * Demo de la landing. Público: el visitante no tiene cuenta. Los topes por IP y
 * globales viven en el servicio.
 */
@Controller('public/demo')
export class DemoController {
  constructor(private readonly sandboxes: DemoSandboxService) {}

  /** Para que el frontend sepa si mostrar los botones de demo real. */
  @Get('status')
  status() {
    return { enabled: isDemoSandboxEnabled() };
  }

  @Post('sandbox')
  @HttpCode(201)
  create(@Body() body: { template?: string }, @Req() req: Request) {
    return this.sandboxes.create(body?.template, clientIp(req));
  }
}
