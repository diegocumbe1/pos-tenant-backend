import { Module } from '@nestjs/common';
import { ProductsController } from './products.controller';
import { ProductsService } from './products.service';
import { CombosService } from './combos.service';

@Module({
  controllers: [ProductsController],
  providers: [ProductsService, CombosService],
})
export class ProductsModule {}
