import { Module } from '@nestjs/common';
import { AbExperimentsService } from './ab-experiments.service.js';
import { AbExperimentsController, AbExperimentsInternalController } from './ab-experiments.controller.js';

@Module({
  controllers: [AbExperimentsController, AbExperimentsInternalController],
  providers: [AbExperimentsService],
  exports: [AbExperimentsService],
})
export class AbExperimentsModule {}
