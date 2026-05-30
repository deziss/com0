import { Module } from '@nestjs/common';
import { AbResultsService } from './ab-results.service.js';
import { AbResultsController } from './ab-results.controller.js';

@Module({
  controllers: [AbResultsController],
  providers: [AbResultsService],
  exports: [AbResultsService],
})
export class AbResultsModule {}
