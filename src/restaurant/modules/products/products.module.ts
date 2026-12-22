import { Module } from '@nestjs/common';
import { ProductsController } from './products.controller';
import { ProductsService } from './products.service';
import { CombosService } from './combos.service';
import { PromotionsModule } from '../promotions/promotions.module';

@Module({
  imports: [PromotionsModule],
  controllers: [ProductsController],
  providers: [ProductsService, CombosService],
})
export class ProductsModule {}
