import { Module } from '@nestjs/common';
import { PersistedQueriesService } from './persisted-queries.service.js';
import { PersistedQueriesController } from './persisted-queries.controller.js';

@Module({
  controllers: [PersistedQueriesController],
  providers: [PersistedQueriesService],
  exports: [PersistedQueriesService],
})
export class PersistedQueriesModule {}
