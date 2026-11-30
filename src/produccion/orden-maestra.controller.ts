import { Body, Controller, Get, Param, Post } from '@nestjs/common';
import { OrdenMaestraService } from './orden-maestra.service.js';
import type { AjusteAlistamientoDto } from './orden-maestra.service.js';

@Controller('produccion/logistica/alistamiento')
export class OrdenMaestraController {
  constructor(private readonly ordenMaestraService: OrdenMaestraService) {}

  @Get(':fecha')
  listar(@Param('fecha') fecha: string) {
    return this.ordenMaestraService.listarAjustes(fecha);
  }

  @Post('ajuste')
  registrar(@Body() dto: AjusteAlistamientoDto) {
    return this.ordenMaestraService.registrarAjuste(dto);
  }
}