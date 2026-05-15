import { Module } from '@nestjs/common';
import { AgentBudgetsService } from './agent-budgets.service.js';
import { AgentBudgetsController } from './agent-budgets.controller.js';

@Module({
  controllers: [AgentBudgetsController],
  providers: [AgentBudgetsService],
  exports: [AgentBudgetsService],
})
export class AgentBudgetsModule {}
