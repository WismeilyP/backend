import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ScheduledProduct } from './scheduled-product.entity.js';
import { ProduccionService } from './produccion.service.js';
import { ProduccionController } from './produccion.controller.js';
import { OrdenMaestraService } from './orden-maestra.service.js';
import { OrdenMaestraController } from './orden-maestra.controller.js';

@Module({
  imports: [TypeOrmModule.forFeature([ScheduledProduct])],
  providers: [ProduccionService, OrdenMaestraService],
  controllers: [ProduccionController, OrdenMaestraController],
})
export class ProduccionModule {}