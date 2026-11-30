import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import * as express from 'express';

async function bootstrap() {
  // bodyParser: false evita que Nest registre su parser de 100 KB por defecto.
  // Así el límite de abajo sí aplica a las imágenes en base64.
  const app = await NestFactory.create(AppModule, { bodyParser: false });

  app.enableCors();

  app.use(express.json({ limit: '15mb' }));
  app.use(express.urlencoded({ limit: '15mb', extended: true }));

  await app.listen(3000);
}
bootstrap();