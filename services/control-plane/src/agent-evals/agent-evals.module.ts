import { Module } from '@nestjs/common';
import { AgentEvalsService } from './agent-evals.service.js';
import { AgentEvalsController } from './agent-evals.controller.js';

@Module({
  controllers: [AgentEvalsController],
  providers: [AgentEvalsService],
  exports: [AgentEvalsService],
})
export class AgentEvalsModule {}
