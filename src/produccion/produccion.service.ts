import { Injectable, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource } from 'typeorm';
import { ScheduledProduct, ScheduleStatus } from './scheduled-product.entity.js';

@Injectable()
export class ProduccionService {
  constructor(
    @InjectRepository(ScheduledProduct)
    private scheduledProductRepository: Repository<ScheduledProduct>,
    private dataSource: DataSource,
  ) {}

  private toSafeNumber(val: any, fallback = 0): number {
    if (val === null || val === undefined || val === '') return fallback;
    const n = Number(val);
    return Number.isFinite(n) ? n : fallback;
  }

  private obtenerFechaColombia(): string {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota' }).format(new Date());
  }

  async findAllByDate(date: string): Promise<ScheduledProduct[]> {
    return this.scheduledProductRepository.find({
      where: { scheduledDate: date },
      relations: { dish: true },
    });
  }

  async obtenerCalendarioCliente(profileId: string): Promise<ScheduledProduct[]> {
    return this.scheduledProductRepository.find({
      where: { profileId },
      relations: { dish: true },
      order: { scheduledDate: 'ASC' }
    });
  }

  async seleccionarMenu(id: string, dishId: string): Promise<ScheduledProduct> {
    const orden = await this.scheduledProductRepository.findOne({ where: { id } });
    if (!orden) throw new BadRequestException('Orden no encontrada');

    if (orden.status === ScheduleStatus.IN_PRODUCTION || orden.status === ScheduleStatus.DELIVERED) {
      throw new BadRequestException('Esta orden ya está cerrada para producción.');
    }

    orden.dishId = dishId;
    orden.status = ScheduleStatus.MENU_SELECTED;
    return this.scheduledProductRepository.save(orden);
  }

  // --- MÓDULO 4: ENSAMBLE Y EMPAQUE ---
  async marcarComoEnsamblado(id: string): Promise<ScheduledProduct> {
    const orden = await this.scheduledProductRepository.findOne({
      where: { id },
      relations: { dish: true }
    });

    if (!orden) throw new BadRequestException('Orden no encontrada');

    if (orden.status !== ScheduleStatus.IN_PRODUCTION) {
      throw new BadRequestException('La orden debe estar en estado IN_PRODUCTION para ser ensamblada.');
    }

    orden.status = ScheduleStatus.ASSEMBLED;
    return this.scheduledProductRepository.save(orden);
  }

  // --- MOTOR DE CIERRE OPERATIVO ---
  async ejecutarCierreOperativo(targetDate: string): Promise<{ procesadas: number, asignacionesAutomaticas: number }> {
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    let asignacionesAutomaticas = 0;
    let procesadas = 0;

    try {
      const ordenesPendientes = await queryRunner.manager.find(ScheduledProduct, {
        where: [
          { scheduledDate: targetDate, status: ScheduleStatus.PENDING_SELECTION },
          { scheduledDate: targetDate, status: ScheduleStatus.MENU_SELECTED }
        ]
      });

      const carteleraDelDia = await queryRunner.manager.query(
        `SELECT dish_id FROM published_menus WHERE target_date = $1 AND is_active = true LIMIT 1`,
        [targetDate]
      );
      const platoPorDefectoId = carteleraDelDia.length > 0 ? carteleraDelDia[0].dish_id : null;

      for (const orden of ordenesPendientes) {
        if (orden.status === ScheduleStatus.PENDING_SELECTION) {
          if (!platoPorDefectoId) {
            throw new BadRequestException(`No hay platos publicados en la cartelera para el ${targetDate}. Imposible realizar asignación automática.`);
          }
          orden.dishId = platoPorDefectoId;
          asignacionesAutomaticas++;
        }

        orden.status = ScheduleStatus.IN_PRODUCTION;
        await queryRunner.manager.save(ScheduledProduct, orden);
        procesadas++;
      }

      await queryRunner.commitTransaction();
      return { procesadas, asignacionesAutomaticas };
    } catch (error) {
      await queryRunner.rollbackTransaction();
      throw error;
    } finally {
      await queryRunner.release();
    }
  }

  // --- MÓDULO 5: LOGÍSTICA Y ENTREGAS ---
  async marcarComoEntregado(id: string): Promise<ScheduledProduct> {
    const orden = await this.scheduledProductRepository.findOne({ where: { id } });
    if (!orden) throw new BadRequestException('Orden no encontrada');

    if (orden.status !== ScheduleStatus.ASSEMBLED) {
      throw new BadRequestException('La orden debe estar en estado ASSEMBLED para poder ser despachada y entregada.');
    }

    orden.status = ScheduleStatus.DELIVERED;
    return this.scheduledProductRepository.save(orden);
  }

  // --- MÓDULO 6: SISTEMA DE PAUSAS Y BILLETERA ---
  async pausarOrden(id: string): Promise<any> {
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      const orden = await queryRunner.manager.findOne(ScheduledProduct, { where: { id } });
      if (!orden) throw new BadRequestException('Orden no encontrada');

      if (['IN_PRODUCTION', 'ASSEMBLED', 'DELIVERED'].includes(orden.status)) {
        throw new BadRequestException('No puedes pausar una orden que ya superó el corte de producción de las 2:00 PM.');
      }

      if (orden.status === ('PAUSED' as ScheduleStatus)) {
        throw new BadRequestException('Esta orden ya se encuentra pausada.');
      }

      orden.status = 'PAUSED' as ScheduleStatus;
      await queryRunner.manager.save(ScheduledProduct, orden);

      const ultimaOrden = await queryRunner.manager.find(ScheduledProduct, {
        where: { profileId: orden.profileId },
        order: { scheduledDate: 'DESC' },
        take: 1
      });

      let fechaBaseStr = orden.scheduledDate;
      if (ultimaOrden.length > 0) {
        fechaBaseStr = ultimaOrden[0].scheduledDate;
      }

      const [year, month, day] = fechaBaseStr.split('-').map(Number);
      const nuevaFecha = new Date(year, month - 1, day + 1);
      const y2 = nuevaFecha.getFullYear();
      const m2 = String(nuevaFecha.getMonth() + 1).padStart(2, '0');
      const d2 = String(nuevaFecha.getDate()).padStart(2, '0');
      const nuevaFechaStr = `${y2}-${m2}-${d2}`;

      const nuevoDia = queryRunner.manager.create(ScheduledProduct, {
        profileId: orden.profileId,
        dishId: null,
        scheduledDate: nuevaFechaStr,
        status: ScheduleStatus.PENDING_SELECTION,
        isExtraProtein: orden.isExtraProtein
      });
      await queryRunner.manager.save(ScheduledProduct, nuevoDia);

      await queryRunner.commitTransaction();
      return {
        mensaje: 'Día pausado exitosamente. Se ha extendido tu plan un día más.',
        nuevoDia: nuevaFechaStr
      };
    } catch (error) {
      await queryRunner.rollbackTransaction();
      throw error;
    } finally {
      await queryRunner.release();
    }
  }

  // --- MÓDULO 7: MÉTRICAS DEL DASHBOARD ---
  async obtenerMetricasDashboard(): Promise<any> {
    const hoy = this.obtenerFechaColombia();
    const [y, m, d] = hoy.split('-').map(Number);
    const sieteDiasAtras = new Date(y, m - 1, d - 6);
    const hace7Dias = `${sieteDiasAtras.getFullYear()}-${String(sieteDiasAtras.getMonth() + 1).padStart(2, '0')}-${String(sieteDiasAtras.getDate()).padStart(2, '0')}`;

    try {
      const ventasResult = await this.dataSource.query(
        `SELECT SUM(amount) as total FROM subscription_payment WHERE status = 'APPROVED'`
      ).catch(() => [{ total: 0 }]);

      const subsResult = await this.dataSource.query(
        `SELECT COUNT(id) as total FROM profile`
      ).catch(() => [{ total: 0 }]);

      const entregasResult = await this.dataSource.query(
        `SELECT status, COUNT(*) as count FROM scheduled_product WHERE scheduled_date = $1 GROUP BY status`,
        [hoy]
      ).catch(() => []);

      const actividadResult = await this.dataSource.query(
        `SELECT scheduled_date as date, COUNT(*) as count 
         FROM scheduled_product 
         WHERE scheduled_date <= $1 AND scheduled_date >= $2
         GROUP BY scheduled_date 
         ORDER BY scheduled_date ASC`,
        [hoy, hace7Dias]
      ).catch(() => []);

      return {
        totalVentas: this.toSafeNumber(ventasResult[0]?.total, 0),
        totalSubs: this.toSafeNumber(subsResult[0]?.total, 0),
        entregasResult,
        actividadResult,
        hoy
      };
    } catch (error) {
      console.error("Error obteniendo métricas:", error);
      throw new BadRequestException('Error al calcular las métricas del dashboard.');
    }
  }

  // --- MÓDULO 8: DIRECTORIO DINÁMICO DE SUSCRIPCIONES ---
  async obtenerDirectorioSuscripciones(): Promise<any[]> {
    try {
      const perfiles = await this.dataSource.query(`SELECT * FROM profile`).catch(() => []);

      const directorio = await Promise.all(perfiles.map(async (p: any) => {
        const ordenes = await this.dataSource.query(
          `SELECT status, scheduled_date as date FROM scheduled_product WHERE "profileId" = $1`, [p.id]
        ).catch(() => []);

        const pagos = await this.dataSource.query(
          `SELECT amount FROM subscription_payment WHERE "profileId" = $1 ORDER BY "createdAt" DESC LIMIT 1`, [p.id]
        ).catch(() => []);

        const pendientes = ordenes.filter((o: any) => o.status !== 'DELIVERED');
        const ultimoPago = pagos[0]?.amount || 0;
        const nombreCliente = p.firstName ? `${p.firstName} ${p.lastName || ''}`.trim() : 'Cliente Sin Nombre';

        return {
          id: p.id,
          nombre: nombreCliente,
          email: p.email || 'Sin correo registrado',
          telefono: p.phone || 'Sin teléfono',
          direccion: p.deliveryAddress || 'Dirección no registrada',
          plan: pendientes.length > 0 ? 'Plan Base' : 'Sin Plan Activo',
          tipo: 'Almuerzos',
          costo: this.toSafeNumber(ultimoPago, 0),
          estado: pendientes.length > 0 ? 'Activo' : 'Inactivo',
          vencimiento: pendientes.length > 0 ? pendientes[pendientes.length - 1].date : 'N/A',
          almuerzos: pendientes.length,
          cenas: 0,
          billetera: 0
        };
      }));

      return directorio;
    } catch (error) {
      console.error("Error obteniendo directorio:", error);
      throw new BadRequestException('Error al cargar la base de datos de clientes.');
    }
  }

  // --- MÓDULO DE TIENDA: PRODUCTOS Y CATEGORÍAS DINÁMICAS ---
  async obtenerProductosTienda(): Promise<any[]> {
    try {
      await this.dataSource.query(`
        CREATE TABLE IF NOT EXISTS store_product (
          id SERIAL PRIMARY KEY,
          sku VARCHAR(50),
          nombre VARCHAR(255) NOT NULL,
          categoria VARCHAR(100) NOT NULL,
          precio NUMERIC(10,2) NOT NULL,
          stock INT NOT NULL DEFAULT 0,
          imagen_url TEXT,
          imagenes_secundarias TEXT
        )
      `);

      await this.dataSource.query(`ALTER TABLE store_product ADD COLUMN IF NOT EXISTS sku VARCHAR(50)`).catch(() => null);
      await this.dataSource.query(`ALTER TABLE store_product ADD COLUMN IF NOT EXISTS imagen_url TEXT`).catch(() => null);
      await this.dataSource.query(`ALTER TABLE store_product ADD COLUMN IF NOT EXISTS imagenes_secundarias TEXT`).catch(() => null);

      return await this.dataSource.query(`SELECT * FROM store_product ORDER BY id ASC`);
    } catch (error) {
      console.error("Error obteniendo productos:", error);
      return [];
    }
  }

  async crearProductoTienda(producto: any): Promise<any> {
    try {
      const result = await this.dataSource.query(`
        INSERT INTO store_product (nombre, categoria, precio, stock, imagen_url, imagenes_secundarias)
        VALUES ($1, $2, $3, $4, $5, $6)
        RETURNING id
      `, [
        producto.nombre,
        producto.categoria,
        this.toSafeNumber(producto.precio, 0),
        this.toSafeNumber(producto.stock, 0),
        producto.imagen_url || '',
        JSON.stringify(producto.imagenes_secundarias || [])
      ]);

      const nuevoId = result[0].id;
      const skuGenerado = `PD-${nuevoId.toString().padStart(3, '0')}`;
      await this.dataSource.query(`UPDATE store_product SET sku = $1 WHERE id = $2`, [skuGenerado, nuevoId]);

      return { success: true, message: 'Producto creado exitosamente', sku: skuGenerado };
    } catch (error) {
      console.error("Error al crear producto:", error);
      throw new BadRequestException('Error guardando en la base de datos.');
    }
  }

  async obtenerCategoriasTienda(): Promise<string[]> {
    try {
      const result = await this.dataSource.query(`SELECT DISTINCT categoria FROM store_product WHERE categoria IS NOT NULL`);
      return result.map((r: any) => r.categoria);
    } catch (error) {
      return [];
    }
  }

  async actualizarProductoTienda(id: number, producto: any): Promise<any> {
    try {
      await this.dataSource.query(`
        UPDATE store_product 
        SET nombre = $1, categoria = $2, precio = $3, stock = $4, imagen_url = $5, imagenes_secundarias = $6
        WHERE id = $7
      `, [
        producto.nombre,
        producto.categoria,
        this.toSafeNumber(producto.precio, 0),
        this.toSafeNumber(producto.stock, 0),
        producto.imagen_url || '',
        JSON.stringify(producto.imagenes_secundarias || []),
        id
      ]);

      return { success: true, message: 'Producto actualizado exitosamente' };
    } catch (error) {
      console.error("Error al actualizar producto:", error);
      throw new BadRequestException('Error actualizando en la base de datos.');
    }
  }

  async eliminarProductoTienda(id: number): Promise<any> {
    try {
      await this.dataSource.query(`DELETE FROM store_product WHERE id = $1`, [id]);
      return { success: true, message: 'Producto eliminado exitosamente' };
    } catch (error) {
      console.error("Error al eliminar producto:", error);
      throw new BadRequestException('Error eliminando de la base de datos.');
    }
  }

  // --- MÓDULO DE AUTENTICACIÓN DINÁMICO ---
  async autenticarUsuario(credenciales: { email: string; password: string }): Promise<any> {
    const { email, password } = credenciales;

    try {
      await this.dataSource.query(`
        CREATE TABLE IF NOT EXISTS auth_user (
          id SERIAL PRIMARY KEY,
          email VARCHAR(255) UNIQUE NOT NULL,
          password VARCHAR(255) NOT NULL,
          role VARCHAR(50) NOT NULL DEFAULT 'CLIENT',
          nombre VARCHAR(255) NOT NULL,
          "profileId" UUID
        )
      `);

      const conteo = await this.dataSource.query(`SELECT COUNT(*) as total FROM auth_user`);
      if (this.toSafeNumber(conteo[0]?.total, 0) === 0) {
        await this.dataSource.query(`
          INSERT INTO auth_user (email, password, role, nombre)
          VALUES 
            ('admin@nutriday.com', 'admin123', 'ADMIN', 'Administrador General'),
            ('cliente@nutriday.com', 'cliente123', 'CLIENT', 'Usuario Principal')
        `);
      }

      const usuarios = await this.dataSource.query(
        `SELECT id, email, role, nombre, "profileId" FROM auth_user WHERE LOWER(email) = LOWER($1) AND password = $2 LIMIT 1`,
        [email.trim(), password.trim()]
      );

      if (!usuarios || usuarios.length === 0) {
        throw new BadRequestException('Credenciales inválidas. Verifica tu correo y contraseña.');
      }

      const usuario = usuarios[0];
      return {
        success: true,
        user: {
          id: usuario.id,
          email: usuario.email,
          role: usuario.role,
          nombre: usuario.nombre,
          profileId: usuario.profileId
        }
      };
    } catch (error: any) {
      console.error("Error en autenticación:", error);
      throw new BadRequestException(error.message || 'Error en el servidor de autenticación.');
    }
  }

  // --- MÓDULO DE MENÚS (CARTELERA) PARA LA LANDING PAGE ---
  async obtenerMenusPublicos(): Promise<any[]> {
    try {
      await this.dataSource.query(`ALTER TABLE master_dishes ADD COLUMN IF NOT EXISTS imagen_url TEXT`).catch(() => null);
      await this.dataSource.query(`ALTER TABLE master_dishes ADD COLUMN IF NOT EXISTS kcal INT DEFAULT 450`).catch(() => null);
      await this.dataSource.query(`ALTER TABLE master_dishes ADD COLUMN IF NOT EXISTS proteina VARCHAR(20) DEFAULT '30g'`).catch(() => null);
      await this.dataSource.query(`ALTER TABLE master_dishes ADD COLUMN IF NOT EXISTS carbos VARCHAR(20) DEFAULT '40g'`).catch(() => null);
      await this.dataSource.query(`ALTER TABLE master_dishes ADD COLUMN IF NOT EXISTS grasas VARCHAR(20) DEFAULT '15g'`).catch(() => null);

      let menus = [];
      try {
        menus = await this.dataSource.query(`
          SELECT 
            id,
            nombre, 
            COALESCE(imagen_url, 'https://images.unsplash.com/photo-1547592180-85f173990554?auto=format&fit=crop&q=80&w=400') as imagen_url,
            COALESCE(kcal, 450) as kcal,
            COALESCE(proteina, '30g') as proteina,
            COALESCE(carbos, '40g') as carbos,
            COALESCE(grasas, '15g') as grasas
          FROM master_dishes 
          LIMIT 4
        `);
      } catch (errorNombre) {
        menus = await this.dataSource.query(`
          SELECT 
            id,
            name as nombre, 
            COALESCE(imagen_url, 'https://images.unsplash.com/photo-1547592180-85f173990554?auto=format&fit=crop&q=80&w=400') as imagen_url,
            COALESCE(kcal, 450) as kcal,
            COALESCE(proteina, '30g') as proteina,
            COALESCE(carbos, '40g') as carbos,
            COALESCE(grasas, '15g') as grasas
          FROM master_dishes 
          LIMIT 4
        `);
      }

      return menus;
    } catch (error) {
      console.error("Error conectando con el catálogo maestro (master_dishes):", error);
      return [];
    }
  }

  // --- MÓDULO DE PLANES COMERCIALES (DINÁMICO) ---
  async obtenerPlanesPublicos(): Promise<any[]> {
    try {
      await this.dataSource.query(`
        CREATE TABLE IF NOT EXISTS subscription_plan (
          id VARCHAR(50) PRIMARY KEY,
          titulo VARCHAR(100) NOT NULL,
          icono VARCHAR(10),
          precio_base DECIMAL(10,2) NOT NULL,
          descripcion TEXT,
          etiquetas JSONB,
          beneficios JSONB,
          nutricion JSONB,
          para_quien TEXT,
          que_recibes TEXT,
          activo BOOLEAN DEFAULT true
        )
      `);

      const conteo = await this.dataSource.query(`SELECT COUNT(*) as total FROM subscription_plan`);
      if (this.toSafeNumber(conteo[0]?.total, 0) < 6) {
        await this.dataSource.query(`DELETE FROM subscription_plan`);

        await this.dataSource.query(`
          INSERT INTO subscription_plan (id, titulo, icono, precio_base, descripcion, etiquetas, beneficios, nutricion, para_quien, que_recibes) VALUES
          ('low-carb', 'Low Carb', '⚡', 12.50, 'Nuestra firma metabólica. Diseñado para mantener la insulina estable y optimizar la quema de grasas sin pasar hambre.', '["SIN GLUTEN", "SIN LÁCTEOS", "KETO FRIENDLY", "NON-GMO"]', '["Control total de picos de glucosa", "Mejora claridad mental y enfoque", "Reducción de inflamación sistémica", "Proteína de alta biodisponibilidad", "Vegetales de bajo índice glucémico"]', '{"cal": "420-480 kcal", "pro": "35g", "car": "12g", "fat": "28g"}', 'Si buscas bajar de peso de forma sostenible, mejorar tu claridad mental o controlar niveles de glucosa.', 'Platos densos en nutrientes, proteínas limpias y grasas saludables. Sin harinas refinadas ni azúcares ocultos.'),
          ('high-protein', 'High Protein', '🥩', 14.00, 'El aliado perfecto para tu entrenamiento y recuperación. Enfocado en la reparación y mantenimiento de masa muscular magra.', '["HIGH PROTEIN", "BAJO EN GRASA", "POST-WORKOUT", "SIN GLUTEN"]', '["Máxima síntesis de proteína", "Perfil completo de aminoácidos", "Saciedad prolongada", "Ideal para recomposición corporal", "Apoyo hormonal saludable"]', '{"cal": "550-620 kcal", "pro": "55g", "car": "25g", "fat": "15g"}', 'Si realizas actividad física intensa, buscas ganar masa muscular o necesitas un extra de saciedad en tu día.', 'Dosis elevadas de aminoácidos esenciales, carbohidratos complejos de absorción lenta y grasas omega-3.'),
          ('plant-based', 'Plant Based', '🌱', 11.50, 'Energía vibrante directamente de la tierra. Una explosión de fitonutrientes y antioxidantes para un cuerpo alcalino.', '["100% VEGANO", "ECO-PACKAGING", "FIBER RICH", "DAIRY FREE"]', '["Alta densidad de fibra prebiótica", "Proteína vegetal de múltiples fuentes", "Cero colesterol y grasas saturadas", "Salud digestiva radical", "Sostenibilidad ambiental"]', '{"cal": "400-450 kcal", "pro": "22g", "car": "55g", "fat": "12g"}', 'Si buscas aumentar tu consumo de fibra, reducir el consumo de productos animales o seguir una dieta vegana equilibrada.', 'Proteínas vegetales de amplio espectro, semillas, granos ancestrales y una variedad infinita de colores.'),
          ('ultralivianos', 'Ultralivianos', '🍃', 11.00, 'Comida que acaricia tu digestión. Especialmente formulado para sensibilidades gástricas y digestiones pesadas.', '["EASY DIGEST", "SLOW COOKED", "LOW FODMAP", "ANTI-INFLAM"]', '["Ingredientes de fácil hidrólisis", "Baja carga glucémica nocturna", "Sin irritantes ni condimentos fuertes", "Optimiza descanso reparador", "Equilibrio electrolítico"]', '{"cal": "350-400 kcal", "pro": "25g", "car": "30g", "fat": "10g"}', 'Si sufres de inflamación abdominal constante, pesadez después de comer o quieres optimizar tu descanso nocturno.', 'Platos con técnicas de cocción suaves, bajos en irritantes y con ingredientes de muy fácil degradación.'),
          ('cardio-energy', 'Cardio Energy', '❤️', 13.00, 'Para quienes aman el movimiento. Carbohidratos complejos y micronutrientes que sostienen tu energía durante todo el día.', '["ENERGY BOOST", "CARB FOCUSED", "IRON RICH", "HYDRATION SUPPORT"]', '["Energía de larga duración", "Reposición óptima de glucógeno", "Bajo en grasas saturadas", "Alta densidad vitamínica", "Soporte cardiovascular"]', '{"cal": "500-550 kcal", "pro": "28g", "car": "65g", "fat": "14g"}', 'Si practicas running, ciclismo o natación y necesitas energía constante sin pesadez.', 'Platos balanceados con granos ancestrales, tubérculos asados y proteínas magras de fácil asimilación.'),
          ('a-medida', 'A Medida', '⚙️', 16.50, 'Tu nutrición, tus reglas. Trabajamos con tu nutricionista personal para seguir tus requerimientos exactos de gramajes y exclusiones.', '["PREMIUM", "FULLY CUSTOM", "CLINICAL", "EXPERT SUPPORT"]', '["Gramaje pesado exacto", "Exclusión total de ingredientes", "Atención prioritaria", "Consultoría mensual express", "Seguimiento metabólico"]', '{"cal": "Varia según plan", "pro": "Custom", "car": "Custom", "fat": "Custom"}', 'Si tienes objetivos específicos de alta competencia, patologías médicas o exclusiones múltiples muy estrictas.', 'Pesaje exacto de cada ingrediente según tu plan clínico. Empaque especial con etiqueta de macros personalizada.')
        `);
      }
      return await this.dataSource.query(`
        SELECT * FROM subscription_plan 
        WHERE activo = true 
        ORDER BY 
          CASE id 
            WHEN 'low-carb' THEN 1
            WHEN 'high-protein' THEN 2
            WHEN 'plant-based' THEN 3
            WHEN 'ultralivianos' THEN 4
            WHEN 'cardio-energy' THEN 5
            WHEN 'a-medida' THEN 6
            ELSE 7 
          END
      `);
    } catch (error) {
      console.error("Error obteniendo planes:", error);
      return [];
    }
  }

  async obtenerPlanesAdmin(): Promise<any[]> {
    try {
      return await this.dataSource.query(`SELECT * FROM subscription_plan ORDER BY precio_base ASC`);
    } catch (error) {
      return [];
    }
  }

  async guardarPlan(plan: any): Promise<any> {
    try {
      const id = plan.id || plan.titulo.toLowerCase().replace(/[^a-z0-9]+/g, '-');
      const existe = await this.dataSource.query(`SELECT id FROM subscription_plan WHERE id = $1`, [id]);

      const etiquetas = JSON.stringify(plan.etiquetas || []);
      const beneficios = JSON.stringify(plan.beneficios || ["Excelente sabor"]);
      const nutricion = JSON.stringify(plan.nutricion || { cal: "400 kcal", pro: "30g", car: "20g", fat: "15g" });

      if (existe.length > 0) {
        await this.dataSource.query(`
          UPDATE subscription_plan 
          SET titulo = $2, icono = $3, precio_base = $4, descripcion = $5, etiquetas = $6, beneficios = $7, nutricion = $8, para_quien = $9, que_recibes = $10
          WHERE id = $1
        `, [id, plan.titulo, plan.icono || '✨', this.toSafeNumber(plan.precio_base, 0), plan.descripcion, etiquetas, beneficios, nutricion, plan.para_quien, plan.que_recibes]);
      } else {
        await this.dataSource.query(`
          INSERT INTO subscription_plan (id, titulo, icono, precio_base, descripcion, etiquetas, beneficios, nutricion, para_quien, que_recibes, activo)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, true)
        `, [id, plan.titulo, plan.icono || '✨', this.toSafeNumber(plan.precio_base, 0), plan.descripcion, etiquetas, beneficios, nutricion, plan.para_quien, plan.que_recibes]);
      }
      return { success: true, id };
    } catch (error) {
      console.error("Error guardando plan:", error);
      throw error;
    }
  }

  async togglePlanActivo(id: string): Promise<any> {
    try {
      await this.dataSource.query(`UPDATE subscription_plan SET activo = NOT activo WHERE id = $1`, [id]);
      return { success: true };
    } catch (error) {
      console.error("Error alternando plan:", error);
      throw error;
    }
  }

  // --- MÓDULO DE AUTENTICACIÓN Y USUARIOS ---
  async inicializarUsuarios() {
    await this.dataSource.query(`
      CREATE TABLE IF NOT EXISTS usuarios (
        id SERIAL PRIMARY KEY,
        nombre VARCHAR(100),
        email VARCHAR(100) UNIQUE,
        password VARCHAR(100),
        telefono VARCHAR(50),
        role VARCHAR(20) DEFAULT 'CLIENT'
      )
    `);
    const admin = await this.dataSource.query(`SELECT * FROM usuarios WHERE email = 'admin@nutriday.com'`);
    if (admin.length === 0) {
      await this.dataSource.query(`INSERT INTO usuarios (nombre, email, password, role) VALUES ('Administrador General', 'admin@nutriday.com', 'admin123', 'ADMIN')`);
    }
  }

  async login(data: any) {
    await this.inicializarUsuarios();
    const users = await this.dataSource.query(`SELECT * FROM usuarios WHERE email = $1 AND password = $2`, [data.email, data.password]);
    if (users.length > 0) {
      const user = users[0];
      delete user.password;
      return { user };
    }
    throw new Error('Credenciales inválidas');
  }

  async registrarCliente(data: any) {
    await this.inicializarUsuarios();
    const existe = await this.dataSource.query(`SELECT id FROM usuarios WHERE email = $1`, [data.email]);
    if (existe.length > 0) throw new Error('El correo electrónico ya está registrado.');

    const res = await this.dataSource.query(`
      INSERT INTO usuarios (nombre, email, password, telefono, role)
      VALUES ($1, $2, $3, $4, 'CLIENT') RETURNING id, nombre, email, role, telefono
    `, [data.nombre, data.email, data.password, data.telefono]);

    return { user: res[0] };
  }

  // =========================================================
  // MÓDULO DE MENÚS, CONSTRUCTOR DE RECETAS (PUNTO 4) Y BIBLIOTECA DE PLATOS (PUNTO 5)
  // =========================================================
  async inicializarBibliotecaPlatos() {
    await this.dataSource.query(`
      CREATE TABLE IF NOT EXISTS categorias_operativas (
        nombre VARCHAR(80) PRIMARY KEY
      )
    `);

    await this.dataSource.query(`
      CREATE TABLE IF NOT EXISTS preparaciones (
        id VARCHAR(100) PRIMARY KEY,
        nombre VARCHAR(150) NOT NULL,
        categoria_operativa VARCHAR(80) NOT NULL,
        categoria VARCHAR(80)
      )
    `);

    await this.dataSource.query(`
      CREATE TABLE IF NOT EXISTS recetas_estandar (
        id VARCHAR(100) PRIMARY KEY,
        codigo VARCHAR(40),
        nombre VARCHAR(150) NOT NULL,
        tipo VARCHAR(30) DEFAULT 'SUBRECETA',
        categoria VARCHAR(80) NOT NULL,
        etiqueta_precio VARCHAR(30) DEFAULT 'Todos',
        etiqueta_tiempo VARCHAR(50) DEFAULT 'Todos',
        etiquetas_dieta JSONB DEFAULT '["Todos"]'::jsonb,
        etiquetas_especificaciones JSONB DEFAULT '["Todos"]'::jsonb,
        etiquetas_alergenos JSONB DEFAULT '[]'::jsonb,
        unidad VARCHAR(20) DEFAULT 'g',
        lote_produccion NUMERIC(12,2) DEFAULT 1000,
        porcion_estandar NUMERIC(10,2) DEFAULT 100,
        imagen_url TEXT,
        ingredientes JSONB DEFAULT '[]'::jsonb,
        empaques JSONB DEFAULT '[]'::jsonb,
        margen_variacion NUMERIC(5,2) DEFAULT 5,
        costo_insumos NUMERIC(12,2) DEFAULT 0,
        costo_total_preparacion NUMERIC(12,2) DEFAULT 0,
        costo_por_plato NUMERIC(12,2) DEFAULT 0,
        costo_por_um NUMERIC(12,4) DEFAULT 0,
        costo_empaque NUMERIC(12,2) DEFAULT 0,
        costo_total_final NUMERIC(12,2) DEFAULT 0,
        pasos_preparacion JSONB DEFAULT '[]'::jsonb,
        notas TEXT,
        ficha_nutricional JSONB DEFAULT '{"calorias":0,"proteina":0,"grasas":0,"carbohidratos":0,"fibra":0}'::jsonb,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    await this.dataSource.query(`
      CREATE TABLE IF NOT EXISTS platos_maestros (
        id VARCHAR(100) PRIMARY KEY,
        nombre_comercial VARCHAR(150) NOT NULL,
        categoria_comercial VARCHAR(50) DEFAULT 'ESENCIAL',
        tipo_comida VARCHAR(50) DEFAULT 'Almuerzo',
        imagen_url TEXT,
        composicion_base JSONB DEFAULT '[]'::jsonb
      )
    `);

    const alterPlatos = [
      `ALTER TABLE platos_maestros ADD COLUMN IF NOT EXISTS codigo VARCHAR(40)`,
      `ALTER TABLE platos_maestros ADD COLUMN IF NOT EXISTS descripcion TEXT DEFAULT ''`,
      `ALTER TABLE platos_maestros ADD COLUMN IF NOT EXISTS etiquetas JSONB DEFAULT '[]'::jsonb`,
      `ALTER TABLE platos_maestros ADD COLUMN IF NOT EXISTS costo_bruto NUMERIC(12,2) DEFAULT 0`,
      `ALTER TABLE platos_maestros ADD COLUMN IF NOT EXISTS costo_empaque NUMERIC(12,2) DEFAULT 0`,
      `ALTER TABLE platos_maestros ADD COLUMN IF NOT EXISTS costo_delivery NUMERIC(12,2) DEFAULT 0`,
      `ALTER TABLE platos_maestros ADD COLUMN IF NOT EXISTS costo_total NUMERIC(12,2) DEFAULT 0`,
      `ALTER TABLE platos_maestros ADD COLUMN IF NOT EXISTS precio_venta NUMERIC(12,2) DEFAULT 0`,
      `ALTER TABLE platos_maestros ADD COLUMN IF NOT EXISTS margen_minimo NUMERIC(5,2) DEFAULT 35`,
      `ALTER TABLE platos_maestros ADD COLUMN IF NOT EXISTS manejo_sopa VARCHAR(60) DEFAULT 'Sin sopa'`,
      `ALTER TABLE platos_maestros ADD COLUMN IF NOT EXISTS ficha_nutricional JSONB DEFAULT '{"calorias":0,"proteina":0,"grasas":0,"carbohidratos":0,"fibra":0}'::jsonb`,
      `ALTER TABLE platos_maestros ADD COLUMN IF NOT EXISTS pasos_preparacion JSONB DEFAULT '[]'::jsonb`,
      `ALTER TABLE platos_maestros ADD COLUMN IF NOT EXISTS notas TEXT DEFAULT ''`
    ];
    for (const q of alterPlatos) {
      try { await this.dataSource.query(q); } catch (e) {}
    }

    await this.dataSource.query(`
      CREATE TABLE IF NOT EXISTS reglas_sustitucion (
        id SERIAL PRIMARY KEY,
        plato_id VARCHAR(100) REFERENCES platos_maestros(id) ON DELETE CASCADE,
        tag_plan VARCHAR(50) NOT NULL,
        categoria_sustituir VARCHAR(80) NOT NULL,
        preparacion_nueva_id VARCHAR(100) REFERENCES preparaciones(id)
      )
    `);
  }

  async obtenerBibliotecaCompleta() {
    await this.inicializarBibliotecaPlatos();
    const platos = await this.dataSource.query(`SELECT * FROM platos_maestros ORDER BY nombre_comercial ASC`);
    const reglas = await this.dataSource.query(`
      SELECT r.id, r.plato_id, r.tag_plan, r.categoria_sustituir, r.preparacion_nueva_id, prep.nombre as nueva_preparacion
      FROM reglas_sustitucion r
      LEFT JOIN preparaciones prep ON r.preparacion_nueva_id = prep.id
    `);
    return { platos, reglas };
  }

  async obtenerPreparaciones(): Promise<any[]> {
    await this.inicializarBibliotecaPlatos();
    return await this.dataSource.query(`SELECT * FROM preparaciones ORDER BY categoria_operativa, nombre`);
  }

  async obtenerRecetasEstandar(): Promise<any[]> {
    await this.inicializarBibliotecaPlatos();
    return await this.dataSource.query(`SELECT * FROM recetas_estandar ORDER BY nombre ASC`);
  }

  async guardarRecetaEstandar(data: any): Promise<any> {
    await this.inicializarBibliotecaPlatos();
    await this.inicializarInventario();

    const nombreLimpio = String(data.nombre || '').trim();
    const id = data.id || nombreLimpio.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    const tipo = data.tipo || 'SUBRECETA';
    const categoria = data.categoria || 'Salsas y aderezos';
    const unidad = data.unidad || 'g';
    const loteProduccion = this.toSafeNumber(data.lote_produccion, 1000);
    const porcionEstandar = this.toSafeNumber(data.porcion_estandar, 100);

    let codigo = data.codigo;
    if (!codigo) {
      const prefijoTipo = tipo === 'SUBRECETA' ? 'SR' : tipo === 'RECETA' ? 'RC' : 'MN';
      const prefijoCat = categoria.substring(0, 2).toUpperCase();
      const total = await this.dataSource.query(`SELECT COUNT(*) as c FROM recetas_estandar`);
      const num = String(this.toSafeNumber(total[0]?.c, 0) + 1).padStart(2, '0');
      codigo = `${prefijoTipo}-${prefijoCat}-${num}`;
    }

    const costoInsumos = this.toSafeNumber(data.costo_insumos, 0);
    const margenVar = this.toSafeNumber(data.margen_variacion, 5);
    const costoTotalPrep = this.toSafeNumber(data.costo_total_preparacion, +(costoInsumos * (1 + margenVar / 100)).toFixed(2));
    const costoPorPlato = this.toSafeNumber(data.costo_por_plato, costoTotalPrep);
    const costoPorUm = loteProduccion > 0 ? +(costoTotalPrep / loteProduccion).toFixed(4) : 0;
    const costoEmpaque = this.toSafeNumber(data.costo_empaque, 0);
    const costoTotalFinal = +(costoTotalPrep + costoEmpaque).toFixed(2);

    await this.dataSource.query(
      `INSERT INTO categorias_operativas (nombre) VALUES ($1) ON CONFLICT DO NOTHING`,
      [categoria]
    ).catch(() => null);

    await this.dataSource.query(`
      INSERT INTO recetas_estandar (
        id, codigo, nombre, tipo, categoria, etiqueta_precio, etiqueta_tiempo,
        etiquetas_dieta, etiquetas_especificaciones, etiquetas_alergenos,
        unidad, lote_produccion, porcion_estandar, imagen_url,
        ingredientes, empaques, margen_variacion, costo_insumos,
        costo_total_preparacion, costo_por_plato, costo_por_um,
        costo_empaque, costo_total_final, pasos_preparacion, notas, ficha_nutricional, updated_at
      )
      VALUES (
        $1, $2, $3, $4, $5, $6, $7,
        $8, $9, $10,
        $11, $12, $13, $14,
        $15, $16, $17, $18,
        $19, $20, $21,
        $22, $23, $24, $25, $26, CURRENT_TIMESTAMP
      )
      ON CONFLICT (id) DO UPDATE SET
        codigo = EXCLUDED.codigo,
        nombre = EXCLUDED.nombre,
        tipo = EXCLUDED.tipo,
        categoria = EXCLUDED.categoria,
        etiqueta_precio = EXCLUDED.etiqueta_precio,
        etiqueta_tiempo = EXCLUDED.etiqueta_tiempo,
        etiquetas_dieta = EXCLUDED.etiquetas_dieta,
        etiquetas_especificaciones = EXCLUDED.etiquetas_especificaciones,
        etiquetas_alergenos = EXCLUDED.etiquetas_alergenos,
        unidad = EXCLUDED.unidad,
        lote_produccion = EXCLUDED.lote_produccion,
        porcion_estandar = EXCLUDED.porcion_estandar,
        imagen_url = EXCLUDED.imagen_url,
        ingredientes = EXCLUDED.ingredientes,
        empaques = EXCLUDED.empaques,
        margen_variacion = EXCLUDED.margen_variacion,
        costo_insumos = EXCLUDED.costo_insumos,
        costo_total_preparacion = EXCLUDED.costo_total_preparacion,
        costo_por_plato = EXCLUDED.costo_por_plato,
        costo_por_um = EXCLUDED.costo_por_um,
        costo_empaque = EXCLUDED.costo_empaque,
        costo_total_final = EXCLUDED.costo_total_final,
        pasos_preparacion = EXCLUDED.pasos_preparacion,
        notas = EXCLUDED.notas,
        ficha_nutricional = EXCLUDED.ficha_nutricional,
        updated_at = CURRENT_TIMESTAMP
    `, [
      id, codigo, nombreLimpio, tipo, categoria,
      data.etiqueta_precio || 'Todos',
      data.etiqueta_tiempo || 'Todos',
      JSON.stringify(data.etiquetas_dieta || ['Todos']),
      JSON.stringify(data.etiquetas_especificaciones || ['Todos']),
      JSON.stringify(data.etiquetas_alergenos || []),
      unidad, loteProduccion, porcionEstandar, data.imagen_url || '',
      JSON.stringify(data.ingredientes || []),
      JSON.stringify(data.empaques || []),
      margenVar, costoInsumos, costoTotalPrep, costoPorPlato, costoPorUm,
      costoEmpaque, costoTotalFinal,
      JSON.stringify(data.pasos_preparacion || []),
      data.notas || '',
      JSON.stringify(data.ficha_nutricional || { calorias: 0, proteina: 0, grasas: 0, carbohidratos: 0, fibra: 0 })
    ]);

    await this.dataSource.query(`
      INSERT INTO preparaciones (id, nombre, categoria_operativa, categoria)
      VALUES ($1, $2, $3, $3)
      ON CONFLICT (id) DO UPDATE SET nombre = EXCLUDED.nombre, categoria_operativa = EXCLUDED.categoria_operativa, categoria = EXCLUDED.categoria
    `, [id, nombreLimpio, categoria]);

    const catLower = categoria.toLowerCase();
    const estacionDefault = catLower.includes('prote') || catLower.includes('pollo') || catLower.includes('res') || catLower.includes('cerdo') || catLower.includes('pescado')
      ? 'Proteínas'
      : catLower.includes('sopa')
      ? 'Sopas'
      : catLower.includes('verdu') || catLower.includes('ensalada')
      ? 'Fríos'
      : catLower.includes('salsa') || catLower.includes('adobo') || catLower.includes('base')
      ? 'Anticipadas'
      : 'Calientes';

    const costoUnitarioNeto = tipo === 'SUBRECETA'
      ? (costoPorUm > 0 ? costoPorUm : 0.015)
      : (porcionEstandar > 0 ? +(costoTotalPrep / porcionEstandar).toFixed(4) : costoPorUm);

    await this.dataSource.query(`
      INSERT INTO inventario_insumos (
        preparacion_id, nombre_custom, categoria_custom, tipo_item, unidad,
        presentacion_compra, factor_conversion, stock_actual, stock_minimo,
        costo_promedio, ubicacion, proveedor, gramos_por_racion, estacion, anticipacion_dias,
        marca, porcentaje_merma, precio_referencia, precio_neto_um
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, 0, 1000, $8, 'Cuarto Frío', 'Producción Interna (Cocina)', $9, $10, $11, 'NutriDay Cocina', 0, $12, $8)
      ON CONFLICT (preparacion_id) DO UPDATE SET
        nombre_custom = EXCLUDED.nombre_custom,
        categoria_custom = EXCLUDED.categoria_custom,
        tipo_item = EXCLUDED.tipo_item,
        unidad = EXCLUDED.unidad,
        presentacion_compra = EXCLUDED.presentacion_compra,
        factor_conversion = EXCLUDED.factor_conversion,
        costo_promedio = EXCLUDED.costo_promedio,
        gramos_por_racion = EXCLUDED.gramos_por_racion,
        estacion = EXCLUDED.estacion,
        precio_referencia = EXCLUDED.precio_referencia,
        precio_neto_um = EXCLUDED.precio_neto_um
    `, [
      id,
      nombreLimpio,
      categoria,
      tipo === 'SUBRECETA' ? 'SUBRECETA' : 'RECETA',
      unidad,
      `Lote x ${loteProduccion} ${unidad}`,
      loteProduccion,
      costoUnitarioNeto,
      porcionEstandar,
      estacionDefault,
      tipo === 'SUBRECETA' ? 1 : 0,
      costoTotalPrep
    ]);

    return { success: true, id, codigo };
  }

  async eliminarRecetaEstandar(id: string): Promise<any> {
    await this.dataSource.query(`DELETE FROM recetas_estandar WHERE id = $1`, [id]);
    return { success: true };
  }

  async guardarPreparacion(data: any): Promise<any> {
    return this.guardarRecetaEstandar({
      nombre: data.nombre,
      categoria: data.categoria_operativa || 'Proteico',
      tipo: data.tipo || 'SUBRECETA',
      unidad: 'g',
      lote_produccion: 1000,
      porcion_estandar: 150
    });
  }

  async guardarPlatoMaestro(data: any): Promise<any> {
    await this.inicializarBibliotecaPlatos();
    const id = data.id || data.nombre_comercial.toLowerCase().replace(/[^a-z0-9]+/g, '-');

    const composicion = typeof data.composicion_base === 'string'
      ? data.composicion_base
      : JSON.stringify(data.composicion_base || []);

    const etiquetas = typeof data.etiquetas === 'string'
      ? data.etiquetas
      : JSON.stringify(data.etiquetas || []);

    const fichaNutricional = typeof data.ficha_nutricional === 'string'
      ? data.ficha_nutricional
      : JSON.stringify(data.ficha_nutricional || { calorias: 0, proteina: 0, grasas: 0, carbohidratos: 0, fibra: 0 });

    const pasosPreparacion = typeof data.pasos_preparacion === 'string'
      ? data.pasos_preparacion
      : JSON.stringify(data.pasos_preparacion || []);

    let codigo = data.codigo;
    if (!codigo) {
      const total = await this.dataSource.query(`SELECT COUNT(*) as c FROM platos_maestros`);
      codigo = `PM-${String(this.toSafeNumber(total[0]?.c, 0) + 1).padStart(2, '0')}`;
    }

    await this.dataSource.query(`
      INSERT INTO platos_maestros (
        id, codigo, nombre_comercial, categoria_comercial, tipo_comida, imagen_url,
        composicion_base, descripcion, etiquetas, costo_bruto, costo_empaque,
        costo_delivery, costo_total, precio_venta, margen_minimo, manejo_sopa,
        ficha_nutricional, pasos_preparacion, notas
      ) 
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
      ON CONFLICT (id) DO UPDATE SET 
        codigo = COALESCE(EXCLUDED.codigo, platos_maestros.codigo),
        nombre_comercial = EXCLUDED.nombre_comercial,
        categoria_comercial = EXCLUDED.categoria_comercial,
        tipo_comida = EXCLUDED.tipo_comida,
        imagen_url = EXCLUDED.imagen_url,
        composicion_base = EXCLUDED.composicion_base,
        descripcion = EXCLUDED.descripcion,
        etiquetas = EXCLUDED.etiquetas,
        costo_bruto = EXCLUDED.costo_bruto,
        costo_empaque = EXCLUDED.costo_empaque,
        costo_delivery = EXCLUDED.costo_delivery,
        costo_total = EXCLUDED.costo_total,
        precio_venta = EXCLUDED.precio_venta,
        margen_minimo = EXCLUDED.margen_minimo,
        manejo_sopa = EXCLUDED.manejo_sopa,
        ficha_nutricional = EXCLUDED.ficha_nutricional,
        pasos_preparacion = EXCLUDED.pasos_preparacion,
        notas = EXCLUDED.notas
    `, [
      id,
      codigo,
      data.nombre_comercial,
      data.categoria_comercial || 'ESENCIAL',
      data.tipo_comida || 'Almuerzo',
      data.imagen_url || null,
      composicion,
      data.descripcion || '',
      etiquetas,
      this.toSafeNumber(data.costo_bruto, 0),
      this.toSafeNumber(data.costo_empaque, 0),
      this.toSafeNumber(data.costo_delivery, 0),
      this.toSafeNumber(data.costo_total, 0),
      this.toSafeNumber(data.precio_venta, 0),
      this.toSafeNumber(data.margen_minimo, 35),
      data.manejo_sopa || 'Sin sopa',
      fichaNutricional,
      pasosPreparacion,
      data.notas || ''
    ]);

    return { success: true, id, codigo };
  }

  async eliminarPlatoMaestro(id: string): Promise<any> {
    await this.dataSource.query(`DELETE FROM platos_maestros WHERE id = $1`, [id]);
    return { success: true };
  }

  async guardarReglaSustitucion(data: any): Promise<any> {
    await this.dataSource.query(`
      INSERT INTO reglas_sustitucion (plato_id, tag_plan, categoria_sustituir, preparacion_nueva_id)
      VALUES ($1, $2, $3, $4)
    `, [data.plato_id, data.tag_plan, data.categoria_sustituir, data.preparacion_nueva_id]);
    return { success: true };
  }

  async eliminarRegla(id: number): Promise<any> {
    await this.dataSource.query(`DELETE FROM reglas_sustitucion WHERE id = $1`, [id]);
    return { success: true };
  }

  // --- GESTOR DE CATEGORÍAS ESTRICTAS ---
  async obtenerCategoriasOperativas(): Promise<any[]> {
    await this.inicializarBibliotecaPlatos();
    return await this.dataSource.query(`SELECT nombre FROM categorias_operativas ORDER BY nombre`);
  }

  async guardarCategoriaOperativa(data: any): Promise<any> {
    await this.inicializarBibliotecaPlatos();
    await this.dataSource.query(`INSERT INTO categorias_operativas (nombre) VALUES ($1) ON CONFLICT DO NOTHING`, [data.nombre.trim()]);
    return { success: true };
  }

  async eliminarCategoriaOperativa(nombre: string): Promise<any> {
    const nombreDecodificado = decodeURIComponent(nombre).trim();
    const listaEstaticas = [
      'Proteico', 'Carbohidrato', 'Verdura', 'Sopa',
      'Bases', 'Adobos', 'Salsas y aderezos', 'Sopas y caldos',
      'Pollo', 'Res', 'Cerdo', 'Pescado', 'Basado en plantas',
      'Verduras y ensaladas', 'Almidones', 'Sustitutos de almidones',
      'Bebidas', 'Postres'
    ];

    if (listaEstaticas.includes(nombreDecodificado)) {
      await this.dataSource.query(`DELETE FROM categorias_operativas WHERE nombre = ANY($1)`, [listaEstaticas]);
    } else {
      await this.dataSource.query(`DELETE FROM categorias_operativas WHERE TRIM(nombre) = $1`, [nombreDecodificado]);
    }
    return { success: true };
  }

  async obtenerTagsPlanesActivos(): Promise<string[]> {
    try {
      const result = await this.dataSource.query(`
        SELECT DISTINCT jsonb_array_elements_text(etiquetas) as tag
        FROM subscription_plan
        WHERE etiquetas IS NOT NULL
      `);
      return result.map((r: any) => r.tag);
    } catch (error) {
      console.error("Error obteniendo tags de planes:", error);
      return [];
    }
  }

  // =========================================================
  // SISTEMA DE RESTRICCIONES
  // =========================================================
  async inicializarRestricciones() {
    await this.dataSource.query(`
      CREATE TABLE IF NOT EXISTS perfil_restricciones (
        id SERIAL PRIMARY KEY,
        profile_id INT NOT NULL,
        ingrediente_vetado VARCHAR(50) REFERENCES preparaciones(id) ON DELETE CASCADE
      )
    `);
  }

  // =========================================================
  // MOTOR DE PROCESAMIENTO PARA EL PORTAL CLIENTE Y NUTRIOPS
  // =========================================================
  async obtenerMenuProcesadoCliente(tagPlan: string, fecha: string, perfilId: number): Promise<any> {
    try {
      await this.inicializarRestricciones();
      await this.inicializarCiclos();

      const fechaLimpia = String(fecha || '').trim().substring(0, 10);

      let platosPublicados = await this.dataSource.query(`
        SELECT p.is_default, p.target_date, m.*
        FROM published_menus p
        JOIN platos_maestros m ON p.dish_id = m.id
        WHERE SUBSTRING(TRIM(p.target_date), 1, 10) = $1
      `, [fechaLimpia]);

      if (platosPublicados.length === 0 && /^\d{4}-\d{2}-\d{2}$/.test(fechaLimpia)) {
        const baseDate = new Date(`${fechaLimpia}T12:00:00Z`);
        const masUnDia = new Date(baseDate.getTime() + 86400000).toISOString().substring(0, 10);
        const menosUnDia = new Date(baseDate.getTime() - 86400000).toISOString().substring(0, 10);

        platosPublicados = await this.dataSource.query(`
          SELECT p.is_default, p.target_date, m.*
          FROM published_menus p
          JOIN platos_maestros m ON p.dish_id = m.id
          WHERE SUBSTRING(TRIM(p.target_date), 1, 10) IN ($1, $2)
        `, [masUnDia, menosUnDia]);
      }

      const preparaciones = await this.dataSource.query(`SELECT * FROM preparaciones`);
      const mapPrep = new Map<string, any>(preparaciones.map((p: any) => [String(p.id), p]));

      const reglas = await this.dataSource.query(`
        SELECT * FROM reglas_sustitucion WHERE UPPER(tag_plan) = UPPER($1)
      `, [tagPlan]);

      const restricciones = await this.dataSource.query(`
        SELECT ingrediente_vetado FROM perfil_restricciones WHERE profile_id = $1
      `, [perfilId]);
      const ingredientesVetados = restricciones.map((r: any) => r.ingrediente_vetado);

      const menuProcesado = platosPublicados.map((plato: any) => {
        let composicion = plato.composicion_base;
        if (typeof composicion === 'string') {
          try { composicion = JSON.parse(composicion); } catch (e) {}
        }
        if (typeof composicion === 'string') {
          try { composicion = JSON.parse(composicion); } catch (e) {}
        }
        if (!Array.isArray(composicion)) composicion = [];

        let platoBloqueado = false;

        const composicionFinal = composicion.map((comp: any) => {
          const catComp = String(comp.categoria || comp.rol || 'General');
          const regla = reglas.find((r: any) =>
            r.plato_id === plato.id && String(r.categoria_sustituir).toUpperCase() === catComp.toUpperCase()
          );

          const idBuscado = regla ? regla.preparacion_nueva_id : (comp.preparacion_id || comp.id || comp.nombre);

          const prepFinal = mapPrep.get(String(idBuscado)) || preparaciones.find((p: any) =>
            String(p.nombre).toLowerCase().trim() === String(idBuscado).toLowerCase().trim() ||
            String(p.id).toLowerCase().trim() === String(idBuscado).toLowerCase().trim()
          );

          if (prepFinal && ingredientesVetados.includes(prepFinal.id)) {
            platoBloqueado = true;
          }

          const porcionEstandar = this.toSafeNumber(comp.porcion_estandar, 0);
          const porcionExtra = this.toSafeNumber(comp.porcion_extra, porcionEstandar);

          return {
            categoria: catComp,
            nombre: prepFinal ? prepFinal.nombre : (comp.nombre || idBuscado || 'Desconocido'),
            preparacion_id: prepFinal ? prepFinal.id : idBuscado,
            porcion_estandar: porcionEstandar,
            porcion_extra: porcionExtra,
            modificado: !!regla
          };
        });

        return {
          id: plato.id,
          nombre_comercial: plato.nombre_comercial,
          categoria_comercial: plato.categoria_comercial,
          tipo_comida: plato.tipo_comida,
          imagen_url: plato.imagen_url,
          is_default: plato.is_default,
          composicion: composicionFinal,
          bloqueado: platoBloqueado
        };
      });

      const menusValidos = menuProcesado.filter((p: any) => !p.bloqueado);

      return {
        almuerzos: menusValidos.filter((p: any) => {
          const t = String(p.tipo_comida || 'Almuerzo').toLowerCase();
          return t.includes('almuerzo') || t.includes('lunch') || t.includes('todos');
        }),
        cenas: menusValidos.filter((p: any) => {
          const t = String(p.tipo_comida || '').toLowerCase();
          return t.includes('cena') || t.includes('dinner') || t.includes('todos');
        })
      };
    } catch (error) {
      console.error("Error procesando menú del cliente:", error);
      return { almuerzos: [], cenas: [] };
    }
  }

  // =========================================================
  // MÓDULO DE CICLOS DE MENÚS (CARTELERA DE PUBLICACIÓN)
  // =========================================================
  async inicializarCiclos() {
    await this.dataSource.query(`
      CREATE TABLE IF NOT EXISTS published_menus (
        id SERIAL PRIMARY KEY,
        target_date VARCHAR(20) NOT NULL,
        dish_id VARCHAR(50) REFERENCES platos_maestros(id) ON DELETE CASCADE,
        is_default BOOLEAN DEFAULT false,
        UNIQUE(target_date, dish_id)
      )
    `);
  }

  async obtenerCiclosPublicados(): Promise<any[]> {
    await this.inicializarCiclos();
    return await this.dataSource.query(`
      SELECT p.id, p.target_date, p.dish_id, p.is_default, 
             m.nombre_comercial, m.tipo_comida, m.imagen_url, m.categoria_comercial
      FROM published_menus p
      JOIN platos_maestros m ON p.dish_id = m.id
      ORDER BY p.target_date ASC
    `);
  }

  async guardarPlatoEnCiclo(data: any): Promise<any> {
    await this.inicializarCiclos();
    const fechaNormalizada = String(data.target_date || '').trim().substring(0, 10);

    if (data.is_default) {
      const plato = await this.dataSource.query(`SELECT tipo_comida FROM platos_maestros WHERE id = $1`, [data.dish_id]);
      if (plato.length > 0) {
        await this.dataSource.query(`
          UPDATE published_menus SET is_default = false 
          WHERE SUBSTRING(TRIM(target_date), 1, 10) = $1 
            AND dish_id IN (SELECT id FROM platos_maestros WHERE tipo_comida = $2)
        `, [fechaNormalizada, plato[0].tipo_comida]);
      }
    }

    await this.dataSource.query(`
      INSERT INTO published_menus (target_date, dish_id, is_default)
      VALUES ($1, $2, $3)
      ON CONFLICT (target_date, dish_id) DO UPDATE SET is_default = $3
    `, [fechaNormalizada, data.dish_id, data.is_default]);

    return { success: true };
  }

  async eliminarPlatoDeCiclo(id: number): Promise<any> {
    await this.dataSource.query(`DELETE FROM published_menus WHERE id = $1`, [id]);
    return { success: true };
  }

  async obtenerRestriccionesPerfil(perfilId: number) {
    await this.inicializarRestricciones();
    const res = await this.dataSource.query(`SELECT ingrediente_vetado FROM perfil_restricciones WHERE profile_id = $1`, [perfilId]);
    return res.map((r: any) => r.ingrediente_vetado);
  }

  async actualizarRestriccionesPerfil(perfilId: number, vetados: string[]) {
    await this.inicializarRestricciones();
    await this.dataSource.query(`DELETE FROM perfil_restricciones WHERE profile_id = $1`, [perfilId]);

    for (const vetado of vetados) {
      await this.dataSource.query(`INSERT INTO perfil_restricciones (profile_id, ingrediente_vetado) VALUES ($1, $2)`, [perfilId, vetado]);
    }
    return { success: true };
  }

  // =========================================================
  // CATÁLOGO DINÁMICO DE RESTRICCIONES
  // =========================================================
  async inicializarOpcionesRestricciones() {
    await this.dataSource.query(`
      CREATE TABLE IF NOT EXISTS opciones_restricciones (
        id VARCHAR(50) PRIMARY KEY,
        icono VARCHAR(10),
        nombre VARCHAR(100)
      )
    `);
  }

  async obtenerOpcionesRestricciones() {
    await this.inicializarOpcionesRestricciones();
    return await this.dataSource.query(`SELECT * FROM opciones_restricciones ORDER BY nombre ASC`);
  }

  async agregarOpcionRestriccion(data: { id: string, icono: string, nombre: string }) {
    await this.inicializarOpcionesRestricciones();
    await this.dataSource.query(
      `INSERT INTO opciones_restricciones (id, icono, nombre) VALUES ($1, $2, $3) ON CONFLICT (id) DO UPDATE SET icono = $2, nombre = $3`,
      [data.id, data.icono, data.nombre]
    );
    return { success: true };
  }

  async eliminarOpcionRestriccion(id: string) {
    await this.dataSource.query(`DELETE FROM opciones_restricciones WHERE id = $1`, [id]);
    return { success: true };
  }

  // =========================================================
  // NUTRIOPS: INVENTARIOS, PRODUCCIÓN Y ENSAMBLE
  // =========================================================
  async inicializarInventario() {
    await this.inicializarBibliotecaPlatos();
    try {
      await this.dataSource.query(`ALTER TABLE preparaciones ADD COLUMN IF NOT EXISTS categoria VARCHAR(100) DEFAULT 'Proteico'`);
    } catch (e) {}

    await this.dataSource.query(`
      CREATE TABLE IF NOT EXISTS inventario_insumos (
        preparacion_id VARCHAR(100) PRIMARY KEY,
        nombre_custom VARCHAR(150),
        categoria_custom VARCHAR(100),
        tipo_item VARCHAR(40) DEFAULT 'MATERIA_PRIMA',
        unidad VARCHAR(20) DEFAULT 'g',
        presentacion_compra VARCHAR(80) DEFAULT 'Bolsa x 1.000 g',
        factor_conversion NUMERIC(12,4) DEFAULT 1000,
        stock_actual DECIMAL(12,2) DEFAULT 5000.00,
        stock_minimo DECIMAL(12,2) DEFAULT 2000.00,
        costo_promedio DECIMAL(12,4) DEFAULT 0.0150,
        ubicacion VARCHAR(60) DEFAULT 'Cuarto Frío',
        proveedor VARCHAR(100) DEFAULT 'Proveedor Central',
        gramos_por_racion INT DEFAULT 150,
        estacion VARCHAR(60) DEFAULT 'Calientes',
        anticipacion_dias INT DEFAULT 0
      )
    `);

    try {
      await this.dataSource.query(`ALTER TABLE inventario_insumos DROP CONSTRAINT IF EXISTS inventario_insumos_preparacion_id_fkey`);
    } catch (e) {}

    const alterCols = [
      `ALTER TABLE inventario_insumos ADD COLUMN IF NOT EXISTS nombre_custom VARCHAR(150)`,
      `ALTER TABLE inventario_insumos ADD COLUMN IF NOT EXISTS categoria_custom VARCHAR(100)`,
      `ALTER TABLE inventario_insumos ADD COLUMN IF NOT EXISTS tipo_item VARCHAR(40) DEFAULT 'MATERIA_PRIMA'`,
      `ALTER TABLE inventario_insumos ADD COLUMN IF NOT EXISTS presentacion_compra VARCHAR(80) DEFAULT 'Bolsa x 1.000 g'`,
      `ALTER TABLE inventario_insumos ADD COLUMN IF NOT EXISTS factor_conversion NUMERIC(12,4) DEFAULT 1000`,
      `ALTER TABLE inventario_insumos ADD COLUMN IF NOT EXISTS costo_promedio DECIMAL(12,4) DEFAULT 0.0150`,
      `ALTER TABLE inventario_insumos ADD COLUMN IF NOT EXISTS ubicacion VARCHAR(60) DEFAULT 'Cuarto Frío'`,
      `ALTER TABLE inventario_insumos ADD COLUMN IF NOT EXISTS proveedor VARCHAR(100) DEFAULT 'Proveedor Central'`,
      `ALTER TABLE inventario_insumos ADD COLUMN IF NOT EXISTS gramos_por_racion INT DEFAULT 150`,
      `ALTER TABLE inventario_insumos ADD COLUMN IF NOT EXISTS estacion VARCHAR(60) DEFAULT 'Calientes'`,
      `ALTER TABLE inventario_insumos ADD COLUMN IF NOT EXISTS anticipacion_dias INT DEFAULT 0`,
      `ALTER TABLE inventario_insumos ADD COLUMN IF NOT EXISTS marca VARCHAR(100) DEFAULT ''`,
      `ALTER TABLE inventario_insumos ADD COLUMN IF NOT EXISTS porcentaje_merma DECIMAL(5,2) DEFAULT 0`,
      `ALTER TABLE inventario_insumos ADD COLUMN IF NOT EXISTS precio_referencia DECIMAL(12,2) DEFAULT 0`,
      `ALTER TABLE inventario_insumos ADD COLUMN IF NOT EXISTS precio_neto_um DECIMAL(12,4) DEFAULT 0`,
      `ALTER TABLE inventario_insumos ADD COLUMN IF NOT EXISTS precio_ultimo DECIMAL(12,2) DEFAULT 0`,
      `ALTER TABLE inventario_insumos ADD COLUMN IF NOT EXISTS stock_maximo DECIMAL(12,2) DEFAULT 12000`,
      `ALTER TABLE inventario_insumos ADD COLUMN IF NOT EXISTS proveedor_alterno VARCHAR(100) DEFAULT ''`,
      `ALTER TABLE ordenes_compra ADD COLUMN IF NOT EXISTS observaciones TEXT DEFAULT ''`
    ];
    for (const q of alterCols) {
      try { await this.dataSource.query(q); } catch (e) {}
    }

    await this.dataSource.query(`
      CREATE TABLE IF NOT EXISTS lotes_inventario (
        id SERIAL PRIMARY KEY,
        item_id VARCHAR(100),
        codigo_lote VARCHAR(60),
        origen VARCHAR(40) DEFAULT 'RECEPCION',
        fecha_ingreso VARCHAR(20),
        fecha_vencimiento VARCHAR(20),
        cantidad_inicial DECIMAL(12,2),
        saldo_actual DECIMAL(12,2),
        ubicacion VARCHAR(60) DEFAULT 'Cuarto Frío',
        estado VARCHAR(30) DEFAULT 'DISPONIBLE'
      )
    `);

    await this.dataSource.query(`
      CREATE TABLE IF NOT EXISTS movimientos_kardex (
        id SERIAL PRIMARY KEY,
        fecha TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        item_id VARCHAR(100),
        nombre_item VARCHAR(150),
        tipo_movimiento VARCHAR(40),
        cantidad DECIMAL(12,2),
        unidad VARCHAR(20),
        costo_unitario DECIMAL(12,4),
        motivo VARCHAR(200),
        usuario VARCHAR(80) DEFAULT 'Jefe de Planta'
      )
    `);

    await this.dataSource.query(`
      CREATE TABLE IF NOT EXISTS ordenes_compra (
        id SERIAL PRIMARY KEY,
        codigo_oc VARCHAR(40),
        proveedor VARCHAR(100),
        item_id VARCHAR(100),
        nombre_item VARCHAR(150),
        presentacion VARCHAR(80),
        factor_conversion NUMERIC(12,4) DEFAULT 1000,
        cantidad_ordenada DECIMAL(10,2),
        cantidad_recibida DECIMAL(10,2) DEFAULT 0,
        cantidad_aceptada DECIMAL(10,2) DEFAULT 0,
        cantidad_rechazada DECIMAL(10,2) DEFAULT 0,
        costo_presentacion DECIMAL(12,2) DEFAULT 15.00,
        temperatura_recepcion VARCHAR(30),
        fecha_vencimiento_lote VARCHAR(20),
        motivo_rechazo VARCHAR(150),
        observaciones TEXT DEFAULT '',
        estado VARCHAR(30) DEFAULT 'ENVIADA',
        fecha_creacion VARCHAR(20)
      )
    `);

    await this.dataSource.query(`
      CREATE TABLE IF NOT EXISTS conciliaciones_inventario (
        id SERIAL PRIMARY KEY,
        fecha TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        item_id VARCHAR(100),
        nombre_item VARCHAR(150),
        saldo_logico DECIMAL(12,2),
        conteo_fisico DECIMAL(12,2),
        diferencia DECIMAL(12,2),
        impacto_economico DECIMAL(12,2),
        motivo VARCHAR(120),
        estado VARCHAR(30) DEFAULT 'APROBADA'
      )
    `);

    await this.dataSource.query(`
      CREATE TABLE IF NOT EXISTS lotes_produccion (
        lote_key VARCHAR(150) PRIMARY KEY,
        fecha VARCHAR(20),
        item_id VARCHAR(100),
        nombre_preparacion VARCHAR(150),
        estacion VARCHAR(60),
        origen VARCHAR(30) DEFAULT 'DEMANDA',
        cantidad_planeada DECIMAL(12,2),
        cantidad_obtenida DECIMAL(12,2) DEFAULT 0,
        cantidad_utilizable DECIMAL(12,2) DEFAULT 0,
        merma DECIMAL(12,2) DEFAULT 0,
        motivo_desviacion VARCHAR(150),
        estado VARCHAR(30) DEFAULT 'PENDIENTE'
      )
    `);

    await this.dataSource.query(`
      CREATE TABLE IF NOT EXISTS ordenes_operativas (
        orden_key VARCHAR(150) PRIMARY KEY,
        fecha VARCHAR(20),
        perfil_id INT,
        cliente VARCHAR(100),
        tipo_comida VARCHAR(30),
        plato VARCHAR(150),
        estado_empaque VARCHAR(30) DEFAULT 'PENDIENTE',
        estado_despacho VARCHAR(30) DEFAULT 'EN_PLANTA',
        unidades_verificadas INT DEFAULT 0,
        lote_descontado BOOLEAN DEFAULT FALSE
      )
    `);
    try {
      await this.dataSource.query(`ALTER TABLE ordenes_operativas ADD COLUMN IF NOT EXISTS unidades_verificadas INT DEFAULT 0`);
    } catch (e) {}
  }

  async obtenerInventario() {
    await this.inicializarInventario();
    const rows = await this.dataSource.query(`
      SELECT 
        i.preparacion_id as id,
        COALESCE(p.nombre, i.nombre_custom, i.preparacion_id) as nombre,
        COALESCE(p.categoria_operativa, i.categoria_custom, p.categoria, 'General') as categoria,
        COALESCE(i.tipo_item, 'MATERIA_PRIMA') as tipo_item,
        COALESCE(i.unidad, 'g') as unidad,
        COALESCE(i.presentacion_compra, 'Bolsa x 1.000 g') as presentacion_compra,
        COALESCE(i.factor_conversion, 1000) as factor_conversion,
        CASE WHEN i.stock_actual = 'NaN' THEN 0 ELSE COALESCE(i.stock_actual, 0) END as stock_actual,
        CASE WHEN i.stock_minimo = 'NaN' THEN 0 ELSE COALESCE(i.stock_minimo, 2000) END as stock_minimo,
        CASE WHEN i.costo_promedio = 'NaN' THEN 0.0150 ELSE COALESCE(i.costo_promedio, 0.0150) END as costo_promedio,
        COALESCE(i.ubicacion, 'Cuarto Frío') as ubicacion,
        COALESCE(i.proveedor, 'Proveedor Central') as proveedor,
        COALESCE(i.gramos_por_racion, 150) as gramos_por_racion,
        COALESCE(i.estacion, 'Calientes') as estacion,
        COALESCE(i.anticipacion_dias, 0) as anticipacion_dias,
        COALESCE(i.marca, '') as marca,
        CASE WHEN i.porcentaje_merma = 'NaN' THEN 0 ELSE COALESCE(i.porcentaje_merma, 0) END as porcentaje_merma,
        CASE WHEN i.precio_referencia = 'NaN' THEN 0 ELSE COALESCE(i.precio_referencia, 0) END as precio_referencia,
        CASE WHEN i.precio_neto_um = 'NaN' THEN 0 ELSE COALESCE(i.precio_neto_um, 0) END as precio_neto_um,
        CASE WHEN i.precio_ultimo = 'NaN' THEN 0 ELSE COALESCE(i.precio_ultimo, 0) END as precio_ultimo,
        CASE WHEN i.stock_maximo = 'NaN' THEN 12000 ELSE COALESCE(i.stock_maximo, 12000) END as stock_maximo,
        COALESCE(i.proveedor_alterno, '') as proveedor_alterno
      FROM inventario_insumos i
      LEFT JOIN preparaciones p ON CAST(p.id AS VARCHAR) = i.preparacion_id
      ORDER BY i.tipo_item ASC, nombre ASC
    `);
    return rows.map((r: any) => ({
      ...r,
      factor_conversion: this.toSafeNumber(r.factor_conversion, 1000),
      stock_actual: this.toSafeNumber(r.stock_actual, 0),
      stock_minimo: this.toSafeNumber(r.stock_minimo, 0),
      costo_promedio: this.toSafeNumber(r.costo_promedio, 0.015),
      gramos_por_racion: this.toSafeNumber(r.gramos_por_racion, 150),
      anticipacion_dias: this.toSafeNumber(r.anticipacion_dias, 0),
      porcentaje_merma: this.toSafeNumber(r.porcentaje_merma, 0),
      precio_referencia: this.toSafeNumber(r.precio_referencia, 0),
      precio_neto_um: this.toSafeNumber(r.precio_neto_um, 0),
      precio_ultimo: this.toSafeNumber(r.precio_ultimo, 0),
      stock_maximo: this.toSafeNumber(r.stock_maximo, 12000)
    }));
  }

  async crearItemMaestroInventario(data: any) {
    await this.inicializarInventario();
    const nombreLimpio = String(data.name || data.nombre || '').trim();
    const tipoItem = data.type || data.tipo_item || 'MATERIA_PRIMA';
    const categoriaLimpia = tipoItem === 'EMPAQUE' ? 'Empaque' : String(data.categoria || 'Proteico').trim();
    const unidad = tipoItem === 'EMPAQUE' ? 'und' : (data.base_unit || data.unidad || 'g');
    const idItem = data.id || nombreLimpio.toLowerCase().replace(/[^a-z0-9]+/g, '-');

    if (tipoItem !== 'EMPAQUE') {
      try {
        await this.dataSource.query(
          `INSERT INTO categorias_operativas (nombre) VALUES ($1) ON CONFLICT DO NOTHING`,
          [categoriaLimpia]
        );
        await this.dataSource.query(
          `INSERT INTO preparaciones (id, nombre, categoria_operativa, categoria) 
           VALUES ($1, $2, $3, $3) 
           ON CONFLICT (id) DO UPDATE SET nombre = EXCLUDED.nombre, categoria_operativa = EXCLUDED.categoria_operativa, categoria = EXCLUDED.categoria`,
          [idItem, nombreLimpio, categoriaLimpia]
        );
      } catch (err) {
        console.error('Aviso sincronizando preparación con AdminHub:', err);
      }
    }

    const stockInicialBase = this.toSafeNumber(data.stock_inicial_base, 0);
    const costoProm = this.toSafeNumber(data.cost_per_unit ?? data.costo_promedio, 0.015);
    const factorConv = this.toSafeNumber(data.factor_conversion, 1000);
    const stockMin = this.toSafeNumber(data.stock_minimo, 2000);
    const stockMax = this.toSafeNumber(data.stock_maximo, 12000);

    await this.dataSource.query(`
      INSERT INTO inventario_insumos (
        preparacion_id, nombre_custom, categoria_custom, tipo_item, unidad,
        presentacion_compra, factor_conversion, stock_actual, stock_minimo, stock_maximo,
        costo_promedio, ubicacion, proveedor, proveedor_alterno, gramos_por_racion, estacion, anticipacion_dias,
        marca, porcentaje_merma, precio_referencia, precio_neto_um
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)
      ON CONFLICT (preparacion_id) DO UPDATE SET
        nombre_custom = EXCLUDED.nombre_custom,
        categoria_custom = EXCLUDED.categoria_custom,
        tipo_item = EXCLUDED.tipo_item,
        unidad = EXCLUDED.unidad,
        presentacion_compra = EXCLUDED.presentacion_compra,
        factor_conversion = EXCLUDED.factor_conversion,
        stock_actual = EXCLUDED.stock_actual,
        stock_minimo = EXCLUDED.stock_minimo,
        stock_maximo = EXCLUDED.stock_maximo,
        ubicacion = EXCLUDED.ubicacion,
        proveedor = EXCLUDED.proveedor,
        proveedor_alterno = EXCLUDED.proveedor_alterno,
        gramos_por_racion = EXCLUDED.gramos_por_racion,
        estacion = EXCLUDED.estacion,
        anticipacion_dias = EXCLUDED.anticipacion_dias,
        marca = EXCLUDED.marca,
        porcentaje_merma = EXCLUDED.porcentaje_merma,
        precio_referencia = EXCLUDED.precio_referencia,
        precio_neto_um = EXCLUDED.precio_neto_um
    `, [
      idItem,
      nombreLimpio,
      categoriaLimpia,
      tipoItem,
      unidad,
      data.presentacion || data.presentacion_compra || 'Bolsa x 1.000 g',
      factorConv,
      stockInicialBase,
      stockMin,
      stockMax,
      costoProm,
      data.ubicacion || 'Cuarto Frío',
      data.proveedor_principal || data.proveedor_principal_id || data.proveedor || 'Proveedor Central',
      data.proveedor_alterno || data.proveedor_alterno_id || '',
      this.toSafeNumber(data.gramos_por_racion, 150),
      data.estacion || 'Calientes',
      this.toSafeNumber(data.anticipacion_dias, 0),
      data.marca || '',
      this.toSafeNumber(data.porcentaje_merma, 0),
      this.toSafeNumber(data.precio_referencia, 0),
      this.toSafeNumber(data.cost_per_unit ?? data.precio_neto_um, 0)
    ]);

    if (stockInicialBase > 0) {
      const codigoLote = `LOT-INI-${Math.floor(100 + Math.random() * 900)}`;
      const hoyCol = this.obtenerFechaColombia();
      const vencDefault = new Date(Date.now() + 14 * 86400000).toISOString().split('T')[0];
      await this.dataSource.query(`
        INSERT INTO lotes_inventario (item_id, codigo_lote, origen, fecha_ingreso, fecha_vencimiento, cantidad_inicial, saldo_actual, ubicacion, estado)
        VALUES ($1, $2, 'SALDO_INICIAL', $3, $4, $5, $5, $6, 'DISPONIBLE')
      `, [idItem, codigoLote, hoyCol, vencDefault, stockInicialBase, data.ubicacion || 'Cuarto Frío']);

      await this.dataSource.query(`
        INSERT INTO movimientos_kardex (item_id, nombre_item, tipo_movimiento, cantidad, unidad, costo_unitario, motivo)
        VALUES ($1, $2, 'SALDO_INICIAL', $3, $4, $5, $6)
      `, [idItem, nombreLimpio, stockInicialBase, unidad, costoProm, `Alta en Maestro de Bodega (${codigoLote})`]);
    }

    return { success: true, id: idItem };
  }

  async actualizarItemInventario(id: string, data: any) {
    await this.inicializarInventario();

    if (data.name || data.nombre) {
      const nuevoNombre = data.name || data.nombre;
      const nuevaCategoria = data.categoria || 'General';
      try {
        await this.dataSource.query(
          `UPDATE preparaciones SET nombre = $2, categoria_operativa = $3, categoria = $3 WHERE id = $1`,
          [String(id), nuevoNombre, nuevaCategoria]
        );
      } catch (e) {
        console.error("Aviso: No se pudo actualizar el nombre en preparaciones", e);
      }
    }

    const optNum = (v: any) => (v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);

    await this.dataSource.query(`
      UPDATE inventario_insumos 
      SET stock_minimo = COALESCE($2, stock_minimo),
          gramos_por_racion = COALESCE($3, gramos_por_racion),
          presentacion_compra = COALESCE($4, presentacion_compra),
          factor_conversion = COALESCE($5, factor_conversion),
          ubicacion = COALESCE($6, ubicacion),
          proveedor = COALESCE($7, proveedor),
          estacion = COALESCE($8, estacion),
          anticipacion_dias = COALESCE($9, anticipacion_dias),
          tipo_item = COALESCE($10, tipo_item),
          marca = COALESCE($11, marca),
          porcentaje_merma = COALESCE($12, porcentaje_merma),
          precio_referencia = COALESCE($13, precio_referencia),
          precio_neto_um = COALESCE($14, precio_neto_um),
          unidad = COALESCE($15, unidad),
          nombre_custom = COALESCE($16, nombre_custom),
          categoria_custom = COALESCE($17, categoria_custom),
          proveedor_alterno = COALESCE($18, proveedor_alterno),
          stock_maximo = COALESCE($19, stock_maximo)
      WHERE preparacion_id = $1
    `, [
      String(id),
      optNum(data.stock_minimo),
      optNum(data.gramos_por_racion),
      data.presentacion || data.presentacion_compra || null,
      optNum(data.factor_conversion),
      data.ubicacion || null,
      data.proveedor_principal || data.proveedor_principal_id || data.proveedor || null,
      data.estacion || null,
      optNum(data.anticipacion_dias),
      data.type || data.tipo_item || null,
      data.marca ?? null,
      optNum(data.porcentaje_merma),
      optNum(data.precio_referencia),
      optNum(data.cost_per_unit ?? data.precio_neto_um),
      data.base_unit || data.unidad || null,
      data.name || data.nombre || null,
      data.categoria || null,
      data.proveedor_alterno ?? data.proveedor_alterno_id ?? null,
      optNum(data.stock_maximo)
    ]);

    return { success: true };
  }

  // =========================================================
  // MÓDULO DE PROVEEDORES (TABLA EN POSTGRESQL)
  // =========================================================
  async inicializarProveedores() {
    await this.dataSource.query(`
      CREATE TABLE IF NOT EXISTS proveedores_maestro (
        id VARCHAR(100) PRIMARY KEY,
        codigo VARCHAR(20),
        nombre VARCHAR(150) NOT NULL,
        documento VARCHAR(80) DEFAULT '',
        contacto VARCHAR(150) DEFAULT '',
        telefono VARCHAR(80) DEFAULT '',
        direccion VARCHAR(255) DEFAULT '',
        correo VARCHAR(150) DEFAULT '',
        categoria VARCHAR(100) DEFAULT '',
        estado VARCHAR(30) DEFAULT 'Activo',
        tipo VARCHAR(60) DEFAULT 'Proveedor principal',
        observaciones TEXT DEFAULT '',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
  }

  async obtenerProveedores() {
    await this.inicializarProveedores();
    return await this.dataSource.query(`
      SELECT * FROM proveedores_maestro
      ORDER BY CAST(NULLIF(codigo, '') AS INTEGER) ASC NULLS LAST, nombre ASC
    `);
  }

  async crearProveedor(data: any) {
    await this.inicializarProveedores();
    const id = data.id || `prov-${Date.now()}`;
    let codigo = data.codigo;
    if (!codigo) {
      const total = await this.dataSource.query(`SELECT COUNT(*) as c FROM proveedores_maestro`);
      codigo = String(this.toSafeNumber(total[0]?.c, 0) + 1);
    }

    await this.dataSource.query(`
      INSERT INTO proveedores_maestro (
        id, codigo, nombre, documento, contacto, telefono,
        direccion, correo, categoria, estado, tipo, observaciones
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
      ON CONFLICT (id) DO UPDATE SET
        nombre = EXCLUDED.nombre,
        documento = EXCLUDED.documento,
        contacto = EXCLUDED.contacto,
        telefono = EXCLUDED.telefono,
        direccion = EXCLUDED.direccion,
        correo = EXCLUDED.correo,
        categoria = EXCLUDED.categoria,
        estado = EXCLUDED.estado,
        tipo = EXCLUDED.tipo,
        observaciones = EXCLUDED.observaciones
    `, [
      String(id),
      String(codigo),
      String(data.nombre || '').trim(),
      data.documento || data.documento_asociado || '',
      data.contacto || '',
      data.telefono || '',
      data.direccion || '',
      data.correo || '',
      data.categoria || '',
      data.estado || 'Activo',
      data.tipo || 'Proveedor principal',
      data.observaciones || ''
    ]);

    return { success: true, id, codigo };
  }

  async actualizarProveedor(id: string, data: any) {
    await this.inicializarProveedores();
    await this.dataSource.query(`
      UPDATE proveedores_maestro
      SET nombre = COALESCE($2, nombre),
          documento = COALESCE($3, documento),
          contacto = COALESCE($4, contacto),
          telefono = COALESCE($5, telefono),
          direccion = COALESCE($6, direccion),
          correo = COALESCE($7, correo),
          categoria = COALESCE($8, categoria),
          estado = COALESCE($9, estado),
          tipo = COALESCE($10, tipo),
          observaciones = COALESCE($11, observaciones)
      WHERE id = $1
    `, [
      String(id),
      data.nombre,
      data.documento ?? data.documento_asociado ?? null,
      data.contacto ?? null,
      data.telefono ?? null,
      data.direccion ?? null,
      data.correo ?? null,
      data.categoria ?? null,
      data.estado ?? null,
      data.tipo ?? null,
      data.observaciones ?? null
    ]);

    return { success: true };
  }

  // CREAR ORDEN DE COMPRA
  async crearOrdenCompra(data: any) {
    await this.inicializarInventario();
    const hoyCol = this.obtenerFechaColombia();
    const codigo = data.codigo_oc || `OC-${hoyCol.slice(5, 10).replace('-', '')}-${Math.floor(100 + Math.random() * 900)}`;

    await this.dataSource.query(`
      INSERT INTO ordenes_compra (
        codigo_oc, proveedor, item_id, nombre_item, presentacion, factor_conversion,
        cantidad_ordenada, costo_presentacion, observaciones, estado, fecha_creacion
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'ENVIADA', $10)
    `, [
      codigo,
      data.proveedor || 'Proveedor sin asignar',
      String(data.item_id),
      data.nombre_item,
      data.presentacion || 'Unidad',
      this.toSafeNumber(data.factor_conversion, 1),
      this.toSafeNumber(data.cantidad_ordenada, 1),
      this.toSafeNumber(data.costo_presentacion, 0),
      data.observaciones || '',
      hoyCol
    ]);
    return { success: true, codigo_oc: codigo };
  }

  // RECEPCIÓN DE MERCANCÍA + CONVERSIÓN A UNIDAD BASE + PROMEDIO PONDERADO + PRECIO ÚLTIMO + FEFO
  async recibirOrdenCompra(ocId: number, data: { recibida: number, aceptada: number, rechazada: number, costo_presentacion: number, temperatura: string, fecha_vencimiento: string, motivo_rechazo?: string }) {
    await this.inicializarInventario();
    const ocs = await this.dataSource.query(`SELECT * FROM ordenes_compra WHERE id = $1`, [Number(ocId)]);
    if (!ocs.length) return { success: false, message: 'Orden de Compra no encontrada' };
    const oc = ocs[0];

    const aceptadaPres = this.toSafeNumber(data.aceptada, 0);
    const rechazadaPres = this.toSafeNumber(data.rechazada, 0);
    const recibidaPres = this.toSafeNumber(data.recibida, aceptadaPres + rechazadaPres);
    const factor = this.toSafeNumber(oc.factor_conversion, 1);
    const costoPres = this.toSafeNumber(data.costo_presentacion ?? oc.costo_presentacion, 0);

    const totalRecibida = +(this.toSafeNumber(oc.cantidad_recibida, 0) + recibidaPres).toFixed(2);
    const totalAceptada = +(this.toSafeNumber(oc.cantidad_aceptada, 0) + aceptadaPres).toFixed(2);
    const totalRechazada = +(this.toSafeNumber(oc.cantidad_rechazada, 0) + rechazadaPres).toFixed(2);

    const ingresoUnidadBase = +(aceptadaPres * factor).toFixed(2);
    const estadoFinal = totalAceptada >= this.toSafeNumber(oc.cantidad_ordenada, 0) ? 'RECIBIDA' : 'PARCIAL';

    await this.dataSource.query(`
      UPDATE ordenes_compra
      SET cantidad_recibida = $2,
          cantidad_aceptada = $3,
          cantidad_rechazada = $4,
          costo_presentacion = $5,
          temperatura_recepcion = $6,
          fecha_vencimiento_lote = $7,
          motivo_rechazo = $8,
          estado = $9
      WHERE id = $1
    `, [Number(ocId), totalRecibida, totalAceptada, totalRechazada, costoPres, data.temperatura || 'Óptima', data.fecha_vencimiento, data.motivo_rechazo || '', estadoFinal]);

    if (ingresoUnidadBase > 0) {
      const items = await this.dataSource.query(`SELECT * FROM inventario_insumos WHERE preparacion_id = $1`, [oc.item_id]);
      const itemActual = items[0];
      const stockAnterior = this.toSafeNumber(itemActual?.stock_actual, 0);
      const costoAnterior = this.toSafeNumber(itemActual?.costo_promedio, 0);
      const valorAnterior = stockAnterior * costoAnterior;
      const valorEntrada = aceptadaPres * costoPres;
      const nuevoStock = +(stockAnterior + ingresoUnidadBase).toFixed(2);
      const nuevoCostoPromedio = nuevoStock > 0 ? +((valorAnterior + valorEntrada) / nuevoStock).toFixed(4) : costoAnterior;

      await this.dataSource.query(`
        UPDATE inventario_insumos
        SET stock_actual = $2,
            costo_promedio = $3,
            precio_ultimo = $4
        WHERE preparacion_id = $1
      `, [oc.item_id, nuevoStock, nuevoCostoPromedio, costoPres]);

      const codigoLote = `LOT-${oc.codigo_oc.replace('OC-', '')}-${Math.floor(10 + Math.random() * 89)}`;
      const hoyCol = this.obtenerFechaColombia();
      await this.dataSource.query(`
        INSERT INTO lotes_inventario (item_id, codigo_lote, origen, fecha_ingreso, fecha_vencimiento, cantidad_inicial, saldo_actual, ubicacion, estado)
        VALUES ($1, $2, $3, $4, $5, $6, $6, $7, 'DISPONIBLE')
      `, [oc.item_id, codigoLote, `OC ${oc.codigo_oc}`, hoyCol, data.fecha_vencimiento || new Date(Date.now() + 14 * 86400000).toISOString().split('T')[0], ingresoUnidadBase, itemActual?.ubicacion || 'Cuarto Frío']);

      await this.dataSource.query(`
        INSERT INTO movimientos_kardex (item_id, nombre_item, tipo_movimiento, cantidad, unidad, costo_unitario, motivo)
        VALUES ($1, $2, 'ENTRADA_RECEPCION', $3, $4, $5, $6)
      `, [oc.item_id, oc.nombre_item, ingresoUnidadBase, itemActual?.unidad || 'g', nuevoCostoPromedio, `Recepción ${oc.codigo_oc} (${aceptadaPres} pres. aceptadas, ${rechazadaPres} rechazadas)`]);
    }

    return { success: true, ingresoUnidadBase, estado: estadoFinal };
  }

  // ANULAR / ELIMINAR ORDEN DE COMPRA PENDIENTE
  async eliminarOrdenCompra(ocId: number) {
    await this.inicializarInventario();
    const ocs = await this.dataSource.query(`SELECT * FROM ordenes_compra WHERE id = $1`, [Number(ocId)]);
    if (!ocs.length) throw new BadRequestException('Orden de Compra no encontrada.');
    if (this.toSafeNumber(ocs[0].cantidad_aceptada, 0) > 0) {
      throw new BadRequestException('No se puede anular una orden que ya ingresó mercancía al inventario.');
    }
    await this.dataSource.query(`DELETE FROM ordenes_compra WHERE id = $1`, [Number(ocId)]);
    return { success: true };
  }

  // AJUSTE MANUAL DE ORDEN DE COMPRA POR EL DIRECTOR
  async actualizarOrdenCompra(ocId: number, data: any) {
    await this.inicializarInventario();
    const ocs = await this.dataSource.query(`SELECT * FROM ordenes_compra WHERE id = $1`, [Number(ocId)]);
    if (!ocs.length) throw new BadRequestException('Orden de Compra no encontrada.');
    if (ocs[0].estado === 'RECIBIDA') {
      throw new BadRequestException('No se puede editar una Orden de Compra que ya fue recibida por completo.');
    }

    const optNum = (v: any) => (v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);

    await this.dataSource.query(`
      UPDATE ordenes_compra
      SET proveedor = COALESCE($2, proveedor),
          presentacion = COALESCE($3, presentacion),
          factor_conversion = COALESCE($4, factor_conversion),
          cantidad_ordenada = COALESCE($5, cantidad_ordenada),
          costo_presentacion = COALESCE($6, costo_presentacion),
          observaciones = COALESCE($7, observaciones)
      WHERE id = $1
    `, [
      Number(ocId),
      data.proveedor || null,
      data.presentacion || null,
      optNum(data.factor_conversion),
      optNum(data.cantidad_ordenada),
      optNum(data.costo_presentacion),
      data.observaciones ?? ''
    ]);
    return { success: true };
  }

  // CONTEO FÍSICO CIEGO Y CONCILIACIÓN AUDITADA
  async registrarConciliacionFisica(data: { item_id: string, conteo_fisico: number, motivo: string }) {
    await this.inicializarInventario();
    const inv = await this.obtenerInventario();
    const item = inv.find((i: any) => String(i.id) === String(data.item_id));
    if (!item) return { success: false, message: 'Ítem no encontrado en bodega' };

    const saldoLogico = this.toSafeNumber(item.stock_actual, 0);
    const conteoFisico = this.toSafeNumber(data.conteo_fisico, saldoLogico);
    const diferencia = +(conteoFisico - saldoLogico).toFixed(2);
    const impacto = +(diferencia * this.toSafeNumber(item.costo_promedio, 0.015)).toFixed(2);

    await this.dataSource.query(`
      INSERT INTO conciliaciones_inventario (item_id, nombre_item, saldo_logico, conteo_fisico, diferencia, impacto_economico, motivo, estado)
      VALUES ($1, $2, $3, $4, $5, $6, $7, 'APROBADA')
    `, [String(item.id), item.nombre, saldoLogico, conteoFisico, diferencia, impacto, data.motivo || 'Conciliación de conteo físico']);

    await this.dataSource.query(`
      UPDATE inventario_insumos SET stock_actual = $2 WHERE preparacion_id = $1
    `, [String(item.id), conteoFisico]);

    await this.dataSource.query(`
      INSERT INTO movimientos_kardex (item_id, nombre_item, tipo_movimiento, cantidad, unidad, costo_unitario, motivo)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
    `, [
      String(item.id), item.nombre,
      diferencia >= 0 ? 'AJUSTE_POSITIVO' : 'AJUSTE_NEGATIVO',
      diferencia, item.unidad, this.toSafeNumber(item.costo_promedio, 0.015),
      `Conciliación Física: ${data.motivo}`
    ]);

    return { success: true, saldoLogico, conteoFisico, diferencia, impacto };
  }

  // FINALIZAR LOTE DE PRODUCCIÓN (VALIDACIÓN ESTRICTA, IDEMPOTENTE POR DELTA, FEFO + KARDEX)
  async finalizarLoteProduccion(data: {
    lote_key: string;
    fecha: string;
    item_id: string;
    nombre: string;
    estacion?: string;
    planeado: number | null;
    obtenido?: number | null;
    utilizable?: number | null;
    motivo_desviacion?: string;
  }) {
    await this.inicializarInventario();

    if (data.planeado === null || data.planeado === undefined || !Number.isFinite(Number(data.planeado)) || Number(data.planeado) <= 0) {
      throw new BadRequestException(`Lote ${data.lote_key}: la cantidad planeada debe ser un número mayor que cero.`);
    }
    const planeado = Number(data.planeado);
    const obtenido = data.obtenido === null || data.obtenido === undefined ? planeado : Number(data.obtenido);
    const utilizable = data.utilizable === null || data.utilizable === undefined ? obtenido : Number(data.utilizable);

    if (!Number.isFinite(obtenido) || obtenido < 0) {
      throw new BadRequestException(`Lote ${data.lote_key}: la cantidad obtenida no es válida (${data.obtenido}).`);
    }
    if (!Number.isFinite(utilizable) || utilizable < 0) {
      throw new BadRequestException(`Lote ${data.lote_key}: la cantidad utilizable no es válida (${data.utilizable}).`);
    }
    const merma = Math.max(0, +(planeado - utilizable).toFixed(2));

    const items = await this.dataSource.query(
      `SELECT * FROM inventario_insumos WHERE preparacion_id = $1`,
      [String(data.item_id)],
    );
    if (!items.length) {
      throw new BadRequestException(`El ítem "${data.item_id}" no existe en inventario.`);
    }
    const it = items[0];
    const stockActual = this.toSafeNumber(it.stock_actual, 0);

    const previo = await this.dataSource.query(
      `SELECT cantidad_utilizable, estado FROM lotes_produccion WHERE lote_key = $1`,
      [data.lote_key],
    );
    const yaFinalizado = previo.length > 0 && previo[0].estado === 'FINALIZADA';
    const utilizablePrevio = yaFinalizado ? this.toSafeNumber(previo[0].cantidad_utilizable, 0) : 0;
    const delta = +(utilizable - utilizablePrevio).toFixed(2);

    await this.dataSource.query(`
      INSERT INTO lotes_produccion (lote_key, fecha, item_id, nombre_preparacion, estacion, cantidad_planeada, cantidad_obtenida, cantidad_utilizable, merma, motivo_desviacion, estado)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'FINALIZADA')
      ON CONFLICT (lote_key) DO UPDATE SET
        cantidad_planeada = EXCLUDED.cantidad_planeada,
        cantidad_obtenida = EXCLUDED.cantidad_obtenida,
        cantidad_utilizable = EXCLUDED.cantidad_utilizable,
        merma = EXCLUDED.merma,
        motivo_desviacion = EXCLUDED.motivo_desviacion,
        estado = 'FINALIZADA'
    `, [
      data.lote_key, data.fecha, String(data.item_id), data.nombre, data.estacion || null,
      planeado, obtenido, utilizable, merma,
      data.motivo_desviacion || 'Dentro de tolerancia (±5%)',
    ]);

    if (delta === 0) {
      return { success: true, delta: 0, faltante: 0 };
    }

    const unidad = it.unidad || 'g';
    const costo = this.toSafeNumber(it.costo_promedio, 0.015);
    let faltante = 0;

    if (delta > 0) {
      let porDescontar = delta;
      const lotesFefo = await this.dataSource.query(`
        SELECT id, saldo_actual FROM lotes_inventario
        WHERE item_id = $1 AND estado = 'DISPONIBLE' AND saldo_actual <> 'NaN' AND saldo_actual > 0
        ORDER BY fecha_vencimiento ASC
      `, [String(data.item_id)]);

      for (const l of lotesFefo) {
        if (porDescontar <= 0) break;
        const saldoLote = this.toSafeNumber(l.saldo_actual, 0);
        const desc = Math.min(saldoLote, porDescontar);
        const nuevoSaldo = +(saldoLote - desc).toFixed(2);
        await this.dataSource.query(`
          UPDATE lotes_inventario
          SET saldo_actual = $2, estado = CASE WHEN CAST($2 AS numeric) <= 0 THEN 'AGOTADO' ELSE 'DISPONIBLE' END
          WHERE id = $1
        `, [l.id, nuevoSaldo]);
        porDescontar = +(porDescontar - desc).toFixed(2);
      }
      faltante = Math.max(0, porDescontar);

      const nuevoStock = Math.max(0, +(stockActual - delta).toFixed(2));
      await this.dataSource.query(
        `UPDATE inventario_insumos SET stock_actual = $2 WHERE preparacion_id = $1`,
        [String(data.item_id), nuevoStock],
      );
      await this.dataSource.query(`
        INSERT INTO movimientos_kardex (item_id, nombre_item, tipo_movimiento, cantidad, unidad, costo_unitario, motivo)
        VALUES ($1, $2, 'CONSUMO_PRODUCCION', $3, $4, $5, $6)
      `, [
        String(data.item_id), data.nombre, -delta, unidad, costo,
        `Lote ${data.lote_key}: utilizable ${utilizable}, anterior ${utilizablePrevio}${faltante > 0 ? `, faltante ${faltante}` : ''}`,
      ]);
    } else {
      const devolver = -delta;
      const destino = await this.dataSource.query(`
        SELECT id FROM lotes_inventario WHERE item_id = $1 AND saldo_actual <> 'NaN' ORDER BY fecha_vencimiento DESC LIMIT 1
      `, [String(data.item_id)]);
      if (destino.length) {
        await this.dataSource.query(`
          UPDATE lotes_inventario SET saldo_actual = saldo_actual + $2, estado = 'DISPONIBLE' WHERE id = $1
        `, [destino[0].id, devolver]);
      }
      const nuevoStock = +(stockActual + devolver).toFixed(2);
      await this.dataSource.query(
        `UPDATE inventario_insumos SET stock_actual = $2 WHERE preparacion_id = $1`,
        [String(data.item_id), nuevoStock],
      );
      await this.dataSource.query(`
        INSERT INTO movimientos_kardex (item_id, nombre_item, tipo_movimiento, cantidad, unidad, costo_unitario, motivo)
        VALUES ($1, $2, 'AJUSTE_CIERRE', $3, $4, $5, $6)
      `, [
        String(data.item_id), data.nombre, devolver, unidad, costo,
        `Ajuste de cierre ${data.lote_key}: utilizable de ${utilizablePrevio} a ${utilizable}`,
      ]);
    }

    return { success: true, delta, faltante };
  }

  // VERIFICAR UNIDADES DE ENSAMBLE Y DESCONTAR KITS DE EMPAQUE
  async cambiarEstadoOrden(data: { orden_key: string, fecha: string, perfil_id: number, cliente: string, tipo_comida: string, plato: string, campo: 'empaque' | 'despacho', valor: string, unidades_esperadas?: number }) {
    await this.inicializarInventario();
    const col = data.campo === 'empaque' ? 'estado_empaque' : 'estado_despacho';
    const unidVerificadas = data.valor === 'EMPACADO' ? this.toSafeNumber(data.unidades_esperadas, 1) : 0;

    await this.dataSource.query(`
      INSERT INTO ordenes_operativas (orden_key, fecha, perfil_id, cliente, tipo_comida, plato, ${col}, unidades_verificadas)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      ON CONFLICT (orden_key) DO UPDATE SET ${col} = EXCLUDED.${col}, unidades_verificadas = EXCLUDED.unidades_verificadas
    `, [data.orden_key, data.fecha, data.perfil_id, data.cliente, data.tipo_comida, data.plato, data.valor, unidVerificadas]);

    if (data.campo === 'empaque' && data.valor === 'EMPACADO') {
      const unidades = this.toSafeNumber(data.unidades_esperadas, 1);
      const empaques = await this.dataSource.query(`SELECT * FROM inventario_insumos WHERE tipo_item = 'EMPAQUE'`);

      for (const emp of empaques) {
        const nom = String(emp.nombre_custom || emp.preparacion_id).toLowerCase();
        let cantDescontar = 0;
        if (nom.includes('etiqueta') || nom.includes('qr')) {
          cantDescontar = unidades;
        } else if (nom.includes('sopa')) {
          cantDescontar = unidades > 1 ? 1 : 0;
        } else {
          cantDescontar = 1;
        }

        if (cantDescontar > 0) {
          const stockEmp = this.toSafeNumber(emp.stock_actual, 0);
          const nuevoStockEmp = Math.max(0, +(stockEmp - cantDescontar).toFixed(2));
          await this.dataSource.query(
            `UPDATE inventario_insumos SET stock_actual = $2 WHERE preparacion_id = $1`,
            [emp.preparacion_id, nuevoStockEmp]
          );
          await this.dataSource.query(`
            INSERT INTO movimientos_kardex (item_id, nombre_item, tipo_movimiento, cantidad, unidad, costo_unitario, motivo)
            VALUES ($1, $2, 'SALIDA_EMPAQUE', $3, 'und', $4, $5)
          `, [emp.preparacion_id, emp.nombre_custom || emp.preparacion_id, -cantDescontar, this.toSafeNumber(emp.costo_promedio, 0.25), `Ensamble verificado ${data.orden_key} (${data.cliente})`]);
        }
      }
    }

    return { success: true };
  }

  async descontarLoteInventario(fecha: string) {
    const dashboard = await this.obtenerDashboardLogistica(fecha);
    if (dashboard.resumen.loteDescontado) {
      return { success: false, message: 'La Orden Maestra de esta jornada ya fue descontada del inventario lógico.' };
    }

    for (const lote of dashboard.lotesCocina) {
      if (lote.estado === 'FINALIZADA') continue;
      await this.finalizarLoteProduccion({
        lote_key: lote.lote_key,
        fecha,
        item_id: lote.id,
        nombre: lote.nombre,
        estacion: lote.estacion,
        planeado: lote.gramos_totales,
        motivo_desviacion: 'Cierre masivo de Orden Maestra',
      });
    }

    for (const ord of dashboard.ordenesCocina) {
      await this.dataSource.query(`
        INSERT INTO ordenes_operativas (orden_key, fecha, perfil_id, cliente, tipo_comida, plato, lote_descontado)
        VALUES ($1, $2, $3, $4, $5, $6, TRUE)
        ON CONFLICT (orden_key) DO UPDATE SET lote_descontado = TRUE
      `, [ord.orden_key, fecha, ord.perfil_id, ord.cliente, ord.tipo_comida, ord.plato]);
    }

    return { success: true };
  }

  // DASHBOARD CENTRAL DE NUTRIOPS
  async obtenerDashboardLogistica(fecha: string) {
    const proveedores = await this.obtenerProveedores();
    await this.inicializarInventario();

    await this.dataSource.query(`
      CREATE TABLE IF NOT EXISTS cuentas_direcciones (
        cuenta_id VARCHAR(50) PRIMARY KEY,
        titular VARCHAR(120),
        direccion TEXT,
        zona VARCHAR(80),
        ventana VARCHAR(80),
        telefono VARCHAR(50),
        notas_entrega TEXT,
        repartidor VARCHAR(100) DEFAULT 'Sin asignar'
      );
    `);

    await this.dataSource.query(`
      INSERT INTO cuentas_direcciones (cuenta_id, titular, direccion, zona, ventana, telefono, notas_entrega, repartidor)
      VALUES ('CTA-FAM-101', 'Familia Palma', 'Transversal 78 #45-12, Apto 502', 'Bogotá Norte (01)', 'Franja AM (05:00 - 07:00)', '+57 310 455 8920', 'Dejar en portería con vigilancia si no contestan citófono.', 'Carlos Mendoza (Moto #04)')
      ON CONFLICT (cuenta_id) DO NOTHING;
    `);

    const dirRows = await this.dataSource.query(`SELECT * FROM cuentas_direcciones`);
    const mapaDir = new Map<string, any>(dirRows.map((d: any) => [d.cuenta_id, d]));
    const dirFam = mapaDir.get('CTA-FAM-101') || {};

    const suscriptoresActivos = [
      {
        id: 1,
        cuenta_id: 'CTA-FAM-101',
        titular: dirFam.titular || 'Familia Palma',
        nombre: 'Juan Sebastián',
        plan: 'LOW CARB',
        categoria_plan: 'ESENCIAL',
        extra_proteina: false,
        direccion: dirFam.direccion || 'Transversal 78 #45-12, Apto 502',
        zona: dirFam.zona || 'Bogotá Norte (01)',
        ventana: dirFam.ventana || 'Franja AM (05:00 - 07:00)',
        telefono: dirFam.telefono || '+57 310 455 8920',
        notas_entrega: dirFam.notas_entrega || 'Dejar en portería',
        repartidor: dirFam.repartidor || 'Carlos Mendoza (Moto #04)'
      },
      {
        id: 2,
        cuenta_id: 'CTA-FAM-101',
        titular: dirFam.titular || 'Familia Palma',
        nombre: 'María Paula',
        plan: 'KETO FRIENDLY',
        categoria_plan: 'PREMIUM',
        extra_proteina: true,
        direccion: dirFam.direccion || 'Transversal 78 #45-12, Apto 502',
        zona: dirFam.zona || 'Bogotá Norte (01)',
        ventana: dirFam.ventana || 'Franja AM (05:00 - 07:00)',
        telefono: dirFam.telefono || '+57 310 455 8920',
        notas_entrega: dirFam.notas_entrega || 'Dejar en portería',
        repartidor: dirFam.repartidor || 'Carlos Mendoza (Moto #04)'
      }
    ];

    const estadosGuardados = await this.dataSource.query(`SELECT * FROM ordenes_operativas WHERE fecha = $1`, [fecha]);
    const mapaEstados = new Map<string, any>();
    estadosGuardados.forEach((e: any) => mapaEstados.set(e.orden_key, e));

    const lotesGuardados = await this.dataSource.query(`SELECT * FROM lotes_produccion WHERE fecha = $1`, [fecha]);
    const mapaLotesProd = new Map<string, any>();
    lotesGuardados.forEach((l: any) => mapaLotesProd.set(l.lote_key, l));

    const ordenesCocina: any[] = [];
    const requerimientoInsumos = new Map<string, { raciones: number, gramosTotales: number }>();

    for (const sub of suscriptoresActivos) {
      try {
        const menuUsuario = await this.obtenerMenuProcesadoCliente(sub.plan, fecha, sub.id);
        const servicios = [
          { tipo: 'Almuerzo', lista: menuUsuario?.almuerzos || [] },
          { tipo: 'Cena', lista: menuUsuario?.cenas || [] }
        ];

        for (const serv of servicios) {
          const platoElegido = serv.lista.find((p: any) => p.is_default) || serv.lista[0];
          if (platoElegido) {
            const ordenKey = `${fecha}-P${sub.id}-${serv.tipo.toUpperCase()}`;
            const estadoDB = mapaEstados.get(ordenKey);
            const comps = platoElegido.composicion || [];

            const tieneSopa = comps.some((c: any) =>
              String(c.categoria || '').toLowerCase().includes('sopa') ||
              String(c.nombre || '').toLowerCase().includes('sopa') ||
              String(c.nombre || '').toLowerCase().includes('crema')
            );
            const unidadesFisicas = tieneSopa ? [
              { codigo: `${ordenKey}-U1`, numeracion: '1/2', tipo_envase: 'Bandeja Principal', descripcion: platoElegido.nombre_comercial },
              { codigo: `${ordenKey}-U2`, numeracion: '2/2', tipo_envase: 'Envase Sopa 12oz', descripcion: comps.find((c: any) => String(c.categoria || '').toLowerCase().includes('sopa'))?.nombre || 'Sopa / Crema del Día' }
            ] : [
              { codigo: `${ordenKey}-U1`, numeracion: '1/1', tipo_envase: 'Bandeja Principal', descripcion: platoElegido.nombre_comercial }
            ];

            ordenesCocina.push({
              orden_key: ordenKey,
              cuenta_id: sub.cuenta_id,
              titular_cuenta: sub.titular,
              perfil_id: sub.id,
              cliente: sub.nombre,
              plan: sub.plan,
              categoria_plan: sub.categoria_plan,
              extra_proteina: sub.extra_proteina,
              plato: platoElegido.nombre_comercial,
              tipo_comida: serv.tipo,
              direccion: sub.direccion,
              zona: sub.zona,
              ventana: sub.ventana,
              unidades_esperadas: unidadesFisicas.length,
              unidades_verificadas: estadoDB?.unidades_verificadas ?? (estadoDB?.estado_empaque === 'EMPACADO' ? unidadesFisicas.length : 0),
              unidades_fisicas: unidadesFisicas,
              estado_empaque: estadoDB?.estado_empaque || 'PENDIENTE',
              estado_despacho: estadoDB?.estado_despacho || 'EN_PLANTA',
              lote_descontado: estadoDB?.lote_descontado || false,
              componentes: comps
            });
          }
        }
      } catch (err) {}
    }

    const inventario = await this.obtenerInventario();
    const nombrePorId = new Map<string, string>(
      inventario.map((i: any) => [String(i.id), String(i.nombre)])
    );
    for (const o of ordenesCocina) {
      o.componentes = (o.componentes || []).map((c: any) => ({
        ...c,
        nombre: nombrePorId.get(String(c.preparacion_id)) || c.nombre || c.preparacion_id,
      }));
    }

    const lotesFefoAll = await this.dataSource.query(`SELECT * FROM lotes_inventario WHERE estado = 'DISPONIBLE' AND saldo_actual <> 'NaN' AND saldo_actual > 0 ORDER BY fecha_vencimiento ASC`);
    const ordenesCompra = await this.dataSource.query(`SELECT * FROM ordenes_compra ORDER BY id DESC LIMIT 30`);
    const movimientosKardex = await this.dataSource.query(`SELECT * FROM movimientos_kardex ORDER BY id DESC LIMIT 35`);
    const conciliaciones = await this.dataSource.query(`SELECT * FROM conciliaciones_inventario ORDER BY id DESC LIMIT 20`);

    // Cálculo único de demanda por receta (sin duplicar bucles)
    const esProteinaCategoria = (cat: string) =>
      ['prote', 'pollo', 'res', 'cerdo', 'pescado'].some((k) => String(cat || '').toLowerCase().includes(k));

    for (const orden of ordenesCocina) {
      for (const comp of orden.componentes || []) {
        const itemInv = inventario.find((i: any) => String(i.id) === String(comp.preparacion_id));
        if (!itemInv) continue;

        const estandar = this.toSafeNumber(comp.porcion_estandar, 0);
        const extra = this.toSafeNumber(comp.porcion_extra, 0);
        const tieneExtra = extra > 0;

        let cantidad: number;
        if (orden.extra_proteina && tieneExtra) {
          cantidad = extra;
        } else if (orden.extra_proteina && esProteinaCategoria(itemInv.categoria)) {
          cantidad = estandar + 50;
        } else {
          cantidad = estandar;
        }

        if (!Number.isFinite(cantidad) || cantidad <= 0) {
          console.warn(`Componente sin porción válida: plato "${orden.plato}", ingrediente "${comp.preparacion_id}"`);
          continue;
        }

        const actual = requerimientoInsumos.get(itemInv.id) || { raciones: 0, gramosTotales: 0 };
        actual.raciones += 1;
        actual.gramosTotales = +(actual.gramosTotales + cantidad).toFixed(2);
        requerimientoInsumos.set(itemInv.id, actual);
      }
    }

    const lotesCocina: any[] = [];
    let valorTotalInventario = 0;

    const explosionInsumos = inventario.map((item: any) => {
      const req = requerimientoInsumos.get(item.id) || { raciones: 0, gramosTotales: 0 };
      const stockActual = this.toSafeNumber(item.stock_actual, 0);
      const stockMinimo = this.toSafeNumber(item.stock_minimo, 0);
      const costoProm = this.toSafeNumber(item.costo_promedio, 0.015);
      const factorConv = this.toSafeNumber(item.factor_conversion, 1000) || 1000;
      valorTotalInventario += stockActual * costoProm;

      const ocAbiertasItem = ordenesCompra.filter((oc: any) => String(oc.item_id) === String(item.id) && (oc.estado === 'ENVIADA' || oc.estado === 'PARCIAL'));
      const pendienteRecibirBase = ocAbiertasItem.reduce((acc: number, oc: any) => {
        const pend = Math.max(0, this.toSafeNumber(oc.cantidad_ordenada, 0) - this.toSafeNumber(oc.cantidad_aceptada, 0));
        return acc + pend * this.toSafeNumber(oc.factor_conversion, 1000);
      }, 0);

      const lotesItem = lotesFefoAll.filter((l: any) => String(l.item_id) === String(item.id));
      const loteProximoFefo = lotesItem[0] || null;

      const necesidadBruta = this.toSafeNumber(req.gramosTotales, 0);
      const compraSugeridaBase = Math.max(0, +(necesidadBruta + stockMinimo - stockActual - pendienteRecibirBase).toFixed(2));
      const presentacionesSugeridas = compraSugeridaBase > 0 ? Math.ceil(compraSugeridaBase / factorConv) : 0;

      let estado = 'OK';
      if (stockActual < necesidadBruta) {
        estado = 'CRITICO';
      } else if (stockActual <= stockMinimo || (stockActual - necesidadBruta) <= stockMinimo) {
        estado = 'ALERTA';
      }

      if (item.tipo_item !== 'EMPAQUE' && (req.raciones > 0 || (item.tipo_item === 'INTERMEDIO' && stockActual < stockMinimo))) {
        const loteKey = `${fecha}-LOT-${item.id}`;
        const estadoLoteDB = mapaLotesProd.get(loteKey);
        const repGramaje = item.tipo_item === 'INTERMEDIO' && stockActual < stockMinimo ? (stockMinimo - stockActual) : 0;
        const totalProducir = +(req.gramosTotales + repGramaje).toFixed(2);

        lotesCocina.push({
          lote_key: loteKey,
          id: item.id,
          nombre: item.nombre,
          categoria: item.categoria,
          tipo_item: item.tipo_item,
          unidad: item.unidad || 'g',
          estacion: item.estacion || 'Calientes',
          anticipacion_dias: this.toSafeNumber(item.anticipacion_dias, 0),
          origen: req.raciones > 0 && repGramaje > 0 ? 'DEMANDA + REPOSICIÓN' : repGramaje > 0 ? 'REPOSICIÓN' : 'DEMANDA',
          raciones: req.raciones,
          requerido_demanda: req.gramosTotales,
          requerido_reposicion: repGramaje,
          gramos_totales: totalProducir,
          kilos_totales: +(totalProducir / 1000).toFixed(2),
          lote_fefo_sugerido: loteProximoFefo?.codigo_lote || 'LOT-GEN',
          vencimiento_fefo: loteProximoFefo?.fecha_vencimiento || 'N/A',
          estado: estadoLoteDB?.estado || 'PENDIENTE',
          cantidad_obtenida: this.toSafeNumber(estadoLoteDB?.cantidad_obtenida, totalProducir),
          cantidad_utilizable: this.toSafeNumber(estadoLoteDB?.cantidad_utilizable, totalProducir),
          merma: this.toSafeNumber(estadoLoteDB?.merma, 0),
          motivo_desviacion: estadoLoteDB?.motivo_desviacion || ''
        });
      }

      return {
        ...item,
        stock_actual: stockActual,
        stock_minimo: stockMinimo,
        raciones_dia: req.raciones,
        requerido_base: necesidadBruta,
        kilos_requeridos: +(necesidadBruta / 1000).toFixed(2),
        pendiente_recibir_base: pendienteRecibirBase,
        compra_sugerida_base: compraSugeridaBase,
        presentaciones_sugeridas: presentacionesSugeridas,
        lote_fefo: loteProximoFefo ? `${loteProximoFefo.codigo_lote} (Vence: ${loteProximoFefo.fecha_vencimiento})` : 'Sin lote activo',
        lotes_detalle: lotesItem,
        deficit: Math.max(0, +(necesidadBruta - stockActual).toFixed(2)),
        estado
      };
    });

    const mapaEntregas = new Map<string, any>();
    for (const ord of ordenesCocina) {
      const infoCuenta = mapaDir.get(ord.cuenta_id) || {};
      const keyEntrega = `${fecha}-${ord.cuenta_id}`;
      const actual = mapaEntregas.get(keyEntrega) || {
        entrega_id: `ENT-${fecha.replace(/-/g, '').slice(4)}-${ord.cuenta_id}`,
        cuenta_id: ord.cuenta_id,
        titular: ord.titular_cuenta,
        direccion: ord.direccion,
        zona: ord.zona,
        ventana: ord.ventana,
        telefono: infoCuenta.telefono || '+57 310 455 8920',
        notas_entrega: infoCuenta.notas_entrega || 'Portería principal',
        repartidor: infoCuenta.repartidor || 'Carlos Mendoza (Moto #04)',
        estado_despacho: ord.estado_despacho || 'EN_PLANTA',
        perfiles: [],
        ordenes: [],
        unidades_esperadas_total: 0,
        unidades_verificadas_total: 0
      };
      if (!actual.perfiles.includes(ord.cliente)) actual.perfiles.push(ord.cliente);
      actual.ordenes.push(ord);
      actual.unidades_esperadas_total += ord.unidades_esperadas;
      actual.unidades_verificadas_total += ord.unidades_verificadas;
      if (ord.estado_despacho && ord.estado_despacho !== 'EN_PLANTA') {
        actual.estado_despacho = ord.estado_despacho;
      }
      mapaEntregas.set(keyEntrega, actual);
    }

    const entregasConsolidadas = Array.from(mapaEntregas.values()).map((ent: any) => ({
      ...ent,
      completa: ent.unidades_esperadas_total > 0 && ent.unidades_verificadas_total >= ent.unidades_esperadas_total,
      estado_liberacion: ent.unidades_esperadas_total > 0 && ent.unidades_verificadas_total >= ent.unidades_esperadas_total ? 'LISTA_DESPACHO' : 'INCOMPLETA'
    }));

    const excepcionesCocina: any[] = [];
    for (const orden of ordenesCocina) {
      if (!orden.componentes || orden.componentes.length === 0) {
        excepcionesCocina.push({
          tipo: 'PLATO_SIN_RECETA',
          orden_key: orden.orden_key,
          plato: orden.plato,
          cliente: orden.cliente,
          mensaje: `"${orden.plato}" no tiene composición cargada; no genera lotes ni insumos.`,
        });
        continue;
      }
      for (const comp of orden.componentes) {
        const existe = inventario.some((i: any) =>
          String(i.id) === String(comp.preparacion_id) ||
          String(i.nombre).toLowerCase().trim() === String(comp.nombre).toLowerCase().trim()
        );
        if (!existe) {
          excepcionesCocina.push({
            tipo: 'COMPONENTE_SIN_INVENTARIO',
            orden_key: orden.orden_key,
            plato: orden.plato,
            componente: comp.nombre,
            mensaje: `El componente "${comp.nombre}" de "${orden.plato}" no existe en inventario.`,
          });
        }
      }
    }

    const loteYaDescontado = lotesCocina.length > 0 && lotesCocina.every((l: any) => l.estado === 'FINALIZADA');

    return {
      fecha,
      resumen: {
        totalPlatosDia: ordenesCocina.length,
        totalUnidadesFisicas: ordenesCocina.reduce((a: number, b: any) => a + b.unidades_esperadas, 0),
        unidadesVerificadas: ordenesCocina.reduce((a: number, b: any) => a + b.unidades_verificadas, 0),
        platosEmpacados: ordenesCocina.filter((o: any) => o.estado_empaque === 'EMPACADO').length,
        entregasListasDespacho: entregasConsolidadas.filter((e: any) => e.completa).length,
        totalEntregasConsolidadas: entregasConsolidadas.length,
        insumosEnAlerta: explosionInsumos.filter((i: any) => i.estado !== 'OK').length,
        totalInsumosCatalogo: inventario.length,
        valorTotalInventario: +valorTotalInventario.toFixed(2),
        ordenesCompraAbiertas: ordenesCompra.filter((o: any) => o.estado === 'ENVIADA' || o.estado === 'PARCIAL').length,
        loteDescontado: loteYaDescontado
      },
      lotesCocina,
      ordenesCocina,
      entregasConsolidadas,
      explosionInsumos,
      ordenesCompra,
      movimientosKardex,
      proveedores,
      conciliaciones,
      excepcionesCocina
    };
  }

  async actualizarDireccionCuenta(data: any) {
    await this.dataSource.query(`
      INSERT INTO cuentas_direcciones (cuenta_id, titular, direccion, zona, ventana, telefono, notas_entrega, repartidor)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      ON CONFLICT (cuenta_id) DO UPDATE SET
        direccion = EXCLUDED.direccion,
        zona = EXCLUDED.zona,
        ventana = EXCLUDED.ventana,
        telefono = EXCLUDED.telefono,
        notas_entrega = EXCLUDED.notas_entrega,
        repartidor = COALESCE(EXCLUDED.repartidor, cuentas_direcciones.repartidor)
    `, [
      data.cuenta_id || 'CTA-FAM-101',
      data.titular || 'Familia Palma',
      data.direccion,
      data.zona || 'Bogotá Norte (01)',
      data.ventana || 'Franja AM (05:00 - 07:00)',
      data.telefono || '+57 310 455 8920',
      data.notas_entrega || '',
      data.repartidor || 'Carlos Mendoza (Moto #04)'
    ]);
    return { success: true };
  }

  async cambiarEstadoDespachoCuenta(data: { fecha: string; cuenta_id: string; estado_despacho: string; repartidor?: string }) {
    if (data.repartidor) {
      await this.dataSource.query(
        `UPDATE cuentas_direcciones SET repartidor = $2 WHERE cuenta_id = $1`,
        [data.cuenta_id, data.repartidor]
      );
    }

    const dashboard = await this.obtenerDashboardLogistica(data.fecha);
    const ordenesCuenta = (dashboard.ordenesCocina || []).filter((o: any) => o.cuenta_id === data.cuenta_id);

    for (const ord of ordenesCuenta) {
      await this.dataSource.query(`
        INSERT INTO ordenes_operativas (orden_key, fecha, estado_empaque, estado_despacho, unidades_verificadas)
        VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (orden_key) DO UPDATE SET
          estado_despacho = EXCLUDED.estado_despacho
      `, [
        ord.orden_key,
        data.fecha,
        ord.estado_empaque || 'EMPACADO',
        data.estado_despacho,
        ord.unidades_verificadas || ord.unidades_esperadas
      ]);
    }

    return { success: true };
  }
}