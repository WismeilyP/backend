import { Entity, PrimaryGeneratedColumn, Column } from 'typeorm';

export enum ItemType {
  INGREDIENT = 'INGREDIENT',
  PACKAGING = 'PACKAGING',
  INTERMEDIATE = 'INTERMEDIATE', 
  RECIPE = 'RECIPE', 
  SUBRECIPE = 'SUBRECIPE' 
}

@Entity('inventory_items')
export class InventoryItem {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar', length: 50, nullable: true })
  codigo: string; 

  // Mapeamos el 'nombre' del front a la columna 'name' de la BD
  @Column({ type: 'varchar', length: 150, name: 'name' })
  nombre: string; 

  @Column({ type: 'enum', enum: ItemType, name: 'type', default: ItemType.INGREDIENT })
  tipo_item: ItemType; 

  @Column({ type: 'varchar', length: 100, nullable: true })
  categoria: string;

  // Mapeamos 'unidad' del front a 'base_unit'
  @Column({ type: 'varchar', length: 20, name: 'base_unit', nullable: true })
  unidad: string; 

  // Mapeamos a las columnas con '_id'
  @Column({ type: 'varchar', length: 100, nullable: true, name: 'proveedor_principal_id' })
  proveedor_principal: string; 

  @Column({ type: 'varchar', length: 100, nullable: true, name: 'proveedor_alterno_id' })
  proveedor_alterno: string; 

  @Column({ type: 'varchar', length: 100, nullable: true })
  marca: string;

  // Mapeamos a 'presentacion'
  @Column({ type: 'varchar', length: 100, nullable: true, name: 'presentacion' })
  presentacion_compra: string; 

  @Column({ type: 'numeric', precision: 10, scale: 4, nullable: true })
  factor_conversion: number;

  @Column({ type: 'numeric', precision: 12, scale: 2, nullable: true })
  precio_referencia: number;

  @Column({ type: 'boolean', default: false })
  impuesto_incluido: boolean; // Si el front envía "No", asegúrate de castearlo a false en el controller

  @Column({ type: 'numeric', precision: 5, scale: 2, default: 0 })
  porcentaje_merma: number;

  // Mapeamos el neto a cost_per_unit
  @Column({ type: 'numeric', precision: 10, scale: 4, name: 'cost_per_unit', nullable: true })
  precio_neto_um: number; 

  @Column({ type: 'varchar', length: 255, nullable: true })
  especificaciones: string;

  @Column({ type: 'numeric', precision: 10, scale: 2, default: 0 })
  stock_minimo: number;

  @Column({ type: 'numeric', precision: 10, scale: 2, default: 0 })
  stock_maximo: number;

  @Column({ type: 'int', default: 1 })
  tiempo_entrega_dias: number;

  @Column({ type: 'boolean', name: 'is_active', default: true })
  isActive: boolean;
}