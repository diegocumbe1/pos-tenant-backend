import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { isDemoSandboxEnabled } from './demo-auth';
import { DemoSandboxService } from './demo-sandbox.service';

const TICK_MS = 15 * 60_000;

/**
 * Borra las demos vencidas (48 h) cada 15 minutos. Sin cola, como los
 * recordatorios: un `setInterval` en la instancia. No necesita tabla de claim
 * porque borrar es idempotente: si dos instancias coinciden, una borra y la
 * otra no encuentra nada.
 */
@Injectable()
export class DemoPurgeService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DemoPurgeService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(private readonly sandboxes: DemoSandboxService) {}

  onModuleInit() {
    if (!isDemoSandboxEnabled()) return;
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref?.();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const deleted = await this.sandboxes.purgeExpired();
      if (deleted > 0) this.logger.log(`Demos vencidas borradas: ${deleted}`);
    } catch (error) {
      this.logger.error(`Borrado de demos falló: ${(error as Error).message}`);
    } finally {
      this.running = false;
    }
  }
}
