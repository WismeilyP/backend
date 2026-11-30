import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { ProduccionService } from './produccion.service.js';

export interface AjusteAlistamientoDto {
  fecha: string;
  lote_key: string;
  cantidad_ajustada: number;
  estacion_nueva?: string;
  motivo: string;
  ajustado_por: string;
}

@Injectable()
export class OrdenMaestraService {
  private tablaLista = false;

  constructor(
    private readonly dataSource: DataSource,
    private readonly produccionService: ProduccionService,
  ) {}

  private async asegurarTabla() {
    if (this.tablaLista) return;
    await this.dataSource.query(`
      CREATE TABLE IF NOT EXISTS orden_maestra_ajustes (
        id SERIAL PRIMARY KEY,
        fecha DATE NOT NULL,
        lote_key VARCHAR(150) NOT NULL,
        cantidad_original NUMERIC(12,2),
        cantidad_ajustada NUMERIC(12,2) NOT NULL,
        estacion_original VARCHAR(60),
        estacion_nueva VARCHAR(60),
        motivo VARCHAR(200) NOT NULL,
        ajustado_por VARCHAR(100) NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    await this.dataSource.query(
      `CREATE INDEX IF NOT EXISTS idx_oma_fecha_lote ON orden_maestra_ajustes (fecha, lote_key)`,
    );
    this.tablaLista = true;
  }

  async listarAjustes(fecha: string) {
    await this.asegurarTabla();
    return this.dataSource.query(
      `SELECT * FROM orden_maestra_ajustes WHERE fecha = $1::date ORDER BY created_at DESC`,
      [fecha],
    );
  }

  async registrarAjuste(dto: AjusteAlistamientoDto) {
    await this.asegurarTabla();

    if (!dto?.fecha || !dto?.lote_key) {
      throw new BadRequestException('Faltan fecha o lote_key.');
    }
    if (!dto.motivo?.trim()) {
      throw new BadRequestException('El motivo del ajuste es obligatorio.');
    }
    if (!dto.ajustado_por?.trim()) {
      throw new BadRequestException('Indica quién realiza el ajuste.');
    }
    const cantidad = Number(dto.cantidad_ajustada);
    if (!Number.isFinite(cantidad) || cantidad < 0) {
      throw new BadRequestException('La cantidad ajustada debe ser un número mayor o igual a cero.');
    }

    // La cantidad original sale del backend, no del frontend.
    const dashboard = await this.produccionService.obtenerDashboardLogistica(dto.fecha);
    const lote = (dashboard.lotesCocina || []).find((l: any) => l.lote_key === dto.lote_key);
    if (!lote) {
      throw new NotFoundException('El lote no existe en la jornada indicada.');
    }
    if (lote.estado === 'FINALIZADA') {
      throw new BadRequestException('El lote ya fue finalizado y no admite ajustes.');
    }

    const [fila] = await this.dataSource.query(
      `INSERT INTO orden_maestra_ajustes
         (fecha, lote_key, cantidad_original, cantidad_ajustada, estacion_original, estacion_nueva, motivo, ajustado_por)
       VALUES ($1::date, $2, $3, $4, $5, $6, $7, $8)
       RETURNING *`,
      [
        dto.fecha,
        dto.lote_key,
        Number(lote.gramos_totales),
        cantidad,
        lote.estacion,
        dto.estacion_nueva || null,
        dto.motivo.trim(),
        dto.ajustado_por.trim(),
      ],
    );
    return fila;
  }
}