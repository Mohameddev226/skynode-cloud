import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { ThrottlerModule, ThrottlerGuard } from '@nestjs/throttler';
import { throttlerOptions } from './common/http/rate-limit.config';
import { APP_GUARD } from '@nestjs/core';
import { PrismaModule } from './prisma/prisma.module';
import { RedisModule } from './redis/redis.module';
import { HealthModule } from './health/health.module';
import { MailModule } from './mail/mail.module';
import { AuthModule } from './auth/auth.module';
import { ProjectsModule } from './projects/projects.module';
import { DatabaseStudioModule } from './database-studio/database-studio.module';
import { AppAuthModule } from './app-auth/app-auth.module';
import { StorageModule } from './storage/storage.module';
import { AuditModule } from './audit/audit.module';
import { BootstrapModule } from './bootstrap/bootstrap.module';
import { RealtimeModule } from './realtime/realtime.module';
import { ApiGatewayModule } from './api-gateway/api-gateway.module';
import { TenantsModule } from './tenants/tenants.module';
import appConfig from './config/app.config';
import databaseConfig from './config/database.config';
import redisConfig from './config/redis.config';
import minioConfig from './config/minio.config';

@Module({
  imports: [
    // ── Configuration ────────────────────────────────────────
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: [
        '../../.env.local',
        '../../.env',
      ],
      load: [appConfig, databaseConfig, redisConfig, minioConfig],
      cache: true,
      expandVariables: true,
    }),

    // ── Rate limiting ────────────────────────────────────────
    // short: 10 requests/second; long: RATE_LIMIT_MAX per RATE_LIMIT_TTL seconds (default
    // 100 per minute). Per client IP and route; see common/http/rate-limit.config.ts.
    ThrottlerModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) =>
        throttlerOptions({
          RATE_LIMIT_TTL: config.get<string>('RATE_LIMIT_TTL'),
          RATE_LIMIT_MAX: config.get<string>('RATE_LIMIT_MAX'),
        }),
    }),

    // ── Infrastructure ───────────────────────────────────────
    PrismaModule,
    RedisModule,

    // ── Feature modules ──────────────────────────────────────
    MailModule,
    HealthModule,
    AuthModule,
    ProjectsModule,
    DatabaseStudioModule,
    AppAuthModule,
    StorageModule,
    AuditModule,
    BootstrapModule,
    RealtimeModule,
    ApiGatewayModule,
    TenantsModule,
  ],
  providers: [
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
  ],
})
export class AppModule {}
