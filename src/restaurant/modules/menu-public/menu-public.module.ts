import { Module } from '@nestjs/common';
import {
  MenuPublicController,
  PublicMenuController,
} from './menu-public.controller';
import { MenuPublicService } from './menu-public.service';
import { PromotionsModule } from '../promotions/promotions.module';

@Module({
  imports: [PromotionsModule],
  controllers: [MenuPublicController, PublicMenuController],
  providers: [MenuPublicService],
  exports: [MenuPublicService],
})
export class MenuPublicModule {}
