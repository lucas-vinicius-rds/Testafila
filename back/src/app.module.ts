import { Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { HttpExceptionFilter } from './common/http-exception.filter.ts';
import { ProxyTokenGuard } from './common/proxy-token.guard.ts';
import { DatabaseModule } from './infra/database/database.module.ts';
import { ProjectsModule } from './modules/projects/projects.module.ts';
import { HealthModule } from './modules/health/health.module.ts';

@Module({
  providers: [
    { provide: APP_FILTER, useClass: HttpExceptionFilter },
    { provide: APP_GUARD, useClass: ProxyTokenGuard },
  ],
  imports: [
    DatabaseModule,
    ProjectsModule,
    HealthModule,
  ],
})
export class AppModule {}
