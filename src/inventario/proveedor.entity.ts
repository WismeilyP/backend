import { Entity, PrimaryGeneratedColumn, Column } from 'typeorm';

@Entity('proveedores')
export class Proveedor {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar', length: 20, unique: true })
  codigo: string;

  @Column({ type: 'varchar', length: 150 })
  nombre: string; // Pescadería Otero

  @Column({ type: 'varchar', length: 50, nullable: true })
  documento_asociado: string; // NIT o RUT

  @Column({ type: 'varchar', length: 100, nullable: true })
  contacto: string; // Mauricio Otero

  @Column({ type: 'varchar', length: 50, nullable: true })
  telefono: string;

  @Column({ type: 'varchar', length: 200, nullable: true })
  direccion: string;

  @Column({ type: 'varchar', length: 100, nullable: true })
  correo: string;

  @Column({ type: 'varchar', length: 100, nullable: true })
  categoria: string; // Pescados y comida de mar

  @Column({ type: 'varchar', length: 50, default: 'Proveedor principal' })
  tipo: string; // Principal, Alterno

  @Column({ type: 'text', nullable: true })
  observaciones: string;

  @Column({ type: 'boolean', name: 'is_active', default: true })
  isActive: boolean;
}