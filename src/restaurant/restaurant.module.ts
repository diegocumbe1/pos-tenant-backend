import { Module } from '@nestjs/common';
import { ProductsModule } from './modules/products/products.module';
import { CategoriesModule } from './modules/categories/categories.module';
import { AreasModule } from './modules/areas/areas.module';
import { TablesModule } from './modules/tables/tables.module';
import { OrdersModule } from './modules/orders/orders.module';
import { KitchenModule } from './modules/kitchen/kitchen.module';
import { ReservationsModule } from './modules/reservations/reservations.module';
import { InventoryModule } from './modules/inventory/inventory.module';
import { MenuPublicModule } from './modules/menu-public/menu-public.module';
import { PrintingModule } from './modules/printing/printing.module';
import { ReceiptsModule } from './modules/receipts/receipts.module';
import { SalesModule } from './modules/sales/sales.module';
import { CashSessionsModule } from './modules/cash-sessions/cash-sessions.module';
import { PosStateModule } from './modules/pos-state/pos-state.module';
import { PromotionsModule } from './modules/promotions/promotions.module';
import { RestaurantSettingsModule } from './modules/restaurant-settings/restaurant-settings.module';

@Module({
  imports: [
    ProductsModule,
    CategoriesModule,
    AreasModule,
    TablesModule,
    OrdersModule,
    KitchenModule,
    ReservationsModule,
    InventoryModule,
    MenuPublicModule,
    PrintingModule,
    ReceiptsModule,
    SalesModule,
    CashSessionsModule,
    PosStateModule,
    PromotionsModule,
    RestaurantSettingsModule,
  ],
})
export class RestaurantModule {}
