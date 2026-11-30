import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { InventoryItem } from './inventory-item.entity.js';

@Injectable()
export class InventarioService {
  constructor(
    @InjectRepository(InventoryItem)
    private inventarioRepository: Repository<InventoryItem>,
  ) {}

  findAll(): Promise<InventoryItem[]> {
    return this.inventarioRepository.find();
  }

  create(itemData: Partial<InventoryItem>): Promise<InventoryItem> {
    const nuevoItem = this.inventarioRepository.create(itemData);
    return this.inventarioRepository.save(nuevoItem);
  }

 // 👇 NUEVO MÉTODO AÑADIDO PARA GUARDAR LAS EDICIONES
  async update(id: string, itemData: Partial<InventoryItem>): Promise<any> {
    // Actualiza los campos enviados (incluyendo marca, merma, nombre, etc)
    await this.inventarioRepository.update(id, itemData);
    // Retorna el ítem ya actualizado
    return this.inventarioRepository.findOneBy({ id: id as any });
  }
  async remove(id: string): Promise<void> {
    await this.inventarioRepository.delete(id);
  }
}