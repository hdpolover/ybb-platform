import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { validateEnv } from './config/env.validation';
import { ScheduleModule } from '@nestjs/schedule';
import { PrismaModule } from '@shared/infrastructure/prisma/prisma.module';
import { CacheModule } from '@shared/infrastructure/cache/cache.module';
import { ThrottlerModule } from '@shared/infrastructure/throttler/throttler.module';
import { RabbitMQModule } from '@shared/infrastructure/rabbitmq/rabbitmq.module';
import { ExcelModule } from '@shared/infrastructure/excel/excel.module';
import { MonitoringModule } from '@shared/infrastructure/monitoring/monitoring.module';
import { GeoIpModule } from '@shared/infrastructure/geoip/geoip.module';
import { CacheController } from '@shared/presentation/cache.controller';
import { MetricsController } from '@shared/presentation/metrics.controller';
import { QueueController } from '@shared/presentation/queue.controller';
import { WinstonModule } from 'nest-winston';
import * as winston from 'winston';
// This tsconfig has esModuleInterop off, and the `.default || LokiTransport`
// fallback below needs whichever shape the CJS module actually exports. An
// ESM import compiles to a bare default access here and breaks Loki logging.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const LokiTransport = require('winston-loki');
import { trace, context } from '@opentelemetry/api';
import { AchievementsModule } from '@modules/achievements/achievements.module';
import { ApplicationsModule } from '@modules/applications/applications.module';
import { AuthModule } from '@modules/auth/auth.module';
import { BrandsModule } from '@modules/brands/brands.module';
import { BrandEmailModule } from '@modules/brand-email/brand-email.module';
import { PartnerContactsModule } from '@modules/partner-contacts/partner-contacts.module';
import { FilesModule } from '@modules/files/files.module';
import { HealthModule } from '@modules/health/health.module';
import { LandingModule } from '@modules/landing/landing.module';
import { LegalModule } from '@modules/legal/legal.module';
import { MetadataModule } from '@modules/metadata/metadata.module';
import { MetaModule } from '@modules/meta/meta.module';
import { NewsletterModule } from '@modules/newsletter/newsletter.module';
import { AiBotModule } from '@modules/ai-bot/ai-bot.module';
import { ParticipantsModule } from '@modules/participants/participants.module';
import { PartnershipsModule } from '@modules/partnerships/partnerships.module';
import { PaymentsModule } from '@modules/payments/payments.module';
import { ProgramsModule } from '@modules/programs/programs.module';
import { ReadinessModule } from '@modules/readiness/readiness.module';
import { StatsModule } from '@modules/stats/stats.module';
import { RevenueModule } from '@modules/stats/revenue/revenue.module';
import { SupportModule } from '@modules/support/support.module';
import { SystemModule } from '@modules/system/system.module';
import { UsersModule } from '@modules/users/users.module';
import { PortalModule } from '@modules/portal/portal.module';
import { RemindersModule } from '@modules/reminders/reminders.module';
import { AuditModule } from '@modules/audit/audit.module';
import { ReportingModule } from '@modules/reporting/reporting.module';
import { AdminsModule } from '@modules/admins/admins.module';
import { AdminAccessRequestsModule } from '@modules/admin-access-requests/admin-access-requests.module';
import { EmailTemplatesModule } from '@modules/email-templates/email-templates.module';
import { PlatformSettingsModule } from '@modules/platform-settings/platform-settings.module';
import { CheckoutModule } from '@modules/checkout/checkout.module';

@Module({
  imports: [
    // Configuration
    //
    // Audit M168: validate fails the whole boot immediately with a readable
    // error when a required var (RABBITMQ_URL, REDIS_PASSWORD) is missing or
    // empty, instead of letting individual services silently fall back to
    // insecure defaults (guest:guest, no Redis password) and only surface a
    // connection error once something first tries to use them.
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: '.env',
      validate: validateEnv,
    }),

    // Logging
    WinstonModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => {
        const transports: winston.transport[] = [
          new winston.transports.Console({
            format: winston.format.combine(
              winston.format.timestamp(),
              winston.format.ms(),
              winston.format.colorize(),
              winston.format.printf(({ timestamp, level, message, context, ...meta }: winston.Logform.TransformableInfo & { timestamp?: unknown; context?: unknown }) => {
                return `${timestamp} [${context || 'Application'}] ${level}: ${message} ${Object.keys(meta).length ? JSON.stringify(meta) : ''}`;
              }),
            ),
          }),
        ];

        const enableLoki = configService.get<string>('ENABLE_LOKI') === 'true';
        
        if (enableLoki) {
          const lokiUrl = configService.get<string>('LOKI_URL') || 'http://host.docker.internal:3110';
          const LokiTransportConstructor = ((LokiTransport as Record<string, unknown>).default || LokiTransport) as new (opts: Record<string, unknown>) => winston.transport;
          transports.push(
            new LokiTransportConstructor({
              host: lokiUrl,
              labels: { job: 'ybb-api' },
              json: true,
              format: winston.format.combine(
                winston.format.timestamp(),
                winston.format((info: winston.Logform.TransformableInfo) => {
                  const span = trace.getSpan(context.active());
                  if (span) {
                    const spanContext = span.spanContext();
                    info.traceId = spanContext.traceId;
                    info.spanId = spanContext.spanId;
                  }
                  return info;
                })(),
                winston.format.json(),
              ),
              replaceTimestamp: true,
              onConnectionError: (err) => console.error('Loki connection error:', err),
            }),
          );
        }

        return {
          transports,
          // Set default level based on env
          level: configService.get('NODE_ENV') === 'production' ? 'info' : 'debug',
        };
      },
    }),

    // Infrastructure
    PrismaModule,
    ScheduleModule.forRoot(),
    CacheModule,
    ThrottlerModule,
    RabbitMQModule,
    ExcelModule,
    MonitoringModule,
    GeoIpModule,

    // Feature modules
    AchievementsModule,
    ApplicationsModule,
    AuthModule,
    BrandsModule,
    BrandEmailModule,
    PartnerContactsModule,
    EmailTemplatesModule,
    FilesModule,
    HealthModule,
    LandingModule,
    LegalModule,
    MetadataModule,
    MetaModule,
    NewsletterModule,
    AiBotModule,
    ParticipantsModule,
    PartnershipsModule,
    PaymentsModule,
    ProgramsModule,
    StatsModule,
    RevenueModule,
    SupportModule,
    SystemModule,
    UsersModule,
    PortalModule,
    RemindersModule,
    AuditModule,
    ReportingModule,
    AdminsModule,
    AdminAccessRequestsModule,
    PlatformSettingsModule,
    ReadinessModule,
    CheckoutModule,
  ],
  controllers: [CacheController, MetricsController, QueueController],
})
export class AppModule { }
