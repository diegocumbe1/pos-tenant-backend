import { Module } from '@nestjs/common';
import { AdminModule } from '../admin/admin.module';
import { DemoController } from './demo.controller';
import { DemoPurgeService } from './demo-purge.service';
import { DemoSandboxService } from './demo-sandbox.service';

/** Demo de la landing: un negocio sandbox por visitante, 48 h. */
@Module({
  imports: [AdminModule],
  controllers: [DemoController],
  providers: [DemoSandboxService, DemoPurgeService],
  exports: [DemoSandboxService],
})
export class DemoModule {}
