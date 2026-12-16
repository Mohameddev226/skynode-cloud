import { NestFactory } from '@nestjs/core';
import { ValidationPipe, Logger, VersioningType } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import { AppModule } from './app.module';
import { HttpExceptionFilter } from './common/filters/http-exception.filter';
import { TransformInterceptor } from './common/interceptors/transform.interceptor';
import { LoggingInterceptor } from './common/interceptors/logging.interceptor';
import { csrfOriginGuard } from './common/middleware/csrf-origin.middleware';
import { isSharedDeployment, publicExampleSecrets, shortSecrets } from './config/secret-safety';
import { resolveTrustProxy } from './common/http/rate-limit.config';
import type { NestExpressApplication } from '@nestjs/platform-express';

async function bootstrap() {
  const logger = new Logger('Bootstrap');

  // ── Validate required environment variables ──────────────────
  const required = ['DATABASE_URL', 'REDIS_URL', 'JWT_SECRET', 'ENCRYPTION_KEY'];
  const missing = required.filter((k) => !process.env[k]);
  if (missing.length > 0) {
    logger.error(`Missing required environment variables: ${missing.join(', ')}`);
    logger.error('Set them in .env or your deployment config before starting.');
    process.exit(1);
  }

  // Published example secrets would let anyone forge tokens or derive project API keys.
  if (isSharedDeployment(process.env)) {
    const published = publicExampleSecrets(process.env);
    if (published.length > 0) {
      logger.error(`${published.join(', ')} still hold the public example value from .env.example.`);
      logger.error('Generate new random values before starting (see the deployment notes).');
      process.exit(1);
    }
    const short = shortSecrets(process.env);
    if (short.length > 0) logger.warn(`${short.join(', ')} are shorter than 32 characters; use long random values.`);
  }

  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: ['log', 'error', 'warn', 'debug', 'verbose'],
  });

  const configService = app.get(ConfigService);

  // ── Client addresses behind reverse proxies ──────────────────
  // req.ip (rate limiting, sessions, audit log) is taken from X-Forwarded-For only for the
  // configured number of proxy hops; see common/http/rate-limit.config.ts.
  const trustProxy = resolveTrustProxy(process.env);
  if (trustProxy.warning) logger.warn(trustProxy.warning);
  app.set('trust proxy', trustProxy.value);
  logger.log(`Client IP: ${trustProxy.reason}`);

  // ── Security ────────────────────────────────────────────────
  app.use(helmet());
  app.use(cookieParser());

  // ── CORS ────────────────────────────────────────────────────
  const corsOrigins = configService.get<string>('CORS_ORIGINS', 'http://localhost:3000');
  app.enableCors({
    origin: corsOrigins.split(',').map((o) => o.trim()),
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'X-Request-ID',
      'X-CSRF-Token',
      'X-Tenant-ID',
      'x-tenant-id',
      'apikey',
      'Range',
      'Prefer',
      'x-client-info',
    ],
  });

  // ── CSRF ────────────────────────────────────────────────────
  // The session cookie is SameSite=None in production (dashboard and API are different sites),
  // so state-changing requests that carry it must come from a trusted origin.
  // In production the dashboard reaches the API through the Netlify proxy, so its requests carry
  // the dashboard origin (DASHBOARD_URL); direct callers come from CORS_ORIGINS or the API itself.
  const csrfTrusted = [
    ...corsOrigins.split(','),
    configService.get<string>('DASHBOARD_URL', 'http://localhost:3000'),
    configService.get<string>('API_URL', 'http://localhost:4000'),
  ];
  if (isSharedDeployment(process.env) && csrfTrusted.every((o) => /^\s*https?:\/\/(localhost|127\.0\.0\.1)(:|\/|\s*$)/i.test(o))) {
    logger.error(
      'DASHBOARD_URL / CORS_ORIGINS only name localhost: dashboard changes (POST/PUT/PATCH/DELETE) will be refused. ' +
        'Set DASHBOARD_URL to the public dashboard origin.',
    );
  }
  app.use(csrfOriginGuard(csrfTrusted));

  // ── Global prefix ──────────────────────────────────────────
  app.setGlobalPrefix('api/v1');

  // ── Global pipes / filters / interceptors ──────────────────
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );
  app.useGlobalFilters(new HttpExceptionFilter());
  app.useGlobalInterceptors(
    new LoggingInterceptor(),
    new TransformInterceptor(),
  );

  // ── Swagger ─────────────────────────────────────────────────
  const swaggerConfig = new DocumentBuilder()
    .setTitle('SkyNode Cloud API')
    .setDescription('Control-plane REST API for the SkyNode Cloud platform')
    .setVersion('1.0')
    .addBearerAuth()
    .addCookieAuth('session')
    .addServer('/api/v1', 'v1')
    .build();

  const document = SwaggerModule.createDocument(app, swaggerConfig);
  SwaggerModule.setup('api/docs', app, document, {
    swaggerOptions: {
      persistAuthorization: true,
      tagsSorter: 'alpha',
      operationsSorter: 'alpha',
    },
  });

  // ── Graceful shutdown ───────────────────────────────────────
  app.enableShutdownHooks();

  // ── Start ───────────────────────────────────────────────────
  const port = configService.get<number>('APP_PORT', 4000);
  await app.listen(port);
  logger.log(`🚀  SkyNode API listening on http://0.0.0.0:${port}`);
  logger.log(`📄  Swagger docs at http://localhost:${port}/api/docs`);
}

bootstrap();
