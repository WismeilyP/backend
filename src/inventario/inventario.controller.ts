import { Controller, Get, Post, Body, Delete, Param } from '@nestjs/common';
import { InventarioService } from './inventario.service.js';
import { InventoryItem } from './inventory-item.entity.js';

@Controller('inventario') // Nota: Si tienes un prefijo global, asegúrate de que coincida con tu front
export class InventarioController {
  constructor(private readonly inventarioService: InventarioService) {}

  @Get()
  obtenerTodos(): Promise<InventoryItem[]> {
    return this.inventarioService.findAll();
  }

  // Ajustado a 'crear' para coincidir con el fetch del frontend: /inventario/crear
  @Post('crear')
  crearItem(@Body() itemData: Partial<InventoryItem>): Promise<InventoryItem> {
    return this.inventarioService.create(itemData);
  }

  // 👇 NUEVA RUTA AÑADIDA PARA RECIBIR LAS EDICIONES DEL FRONTEND
  @Post(':id')
  actualizarItem(
    @Param('id') id: string, 
    @Body() itemData: Partial<InventoryItem>
  ): Promise<InventoryItem> {
    return this.inventarioService.update(id, itemData);
  }

  @Delete(':id')
  eliminarItem(@Param('id') id: string): Promise<void> {
    return this.inventarioService.remove(id);
  }
}