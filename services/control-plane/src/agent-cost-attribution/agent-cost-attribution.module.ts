import { Module } from '@nestjs/common';
import { AgentCostAttributionService } from './agent-cost-attribution.service.js';
import { AgentCostAttributionController } from './agent-cost-attribution.controller.js';
import { AgentBudgetsModule } from '../agent-budgets/agent-budgets.module.js';

@Module({
  imports: [AgentBudgetsModule],
  controllers: [AgentCostAttributionController],
  providers: [AgentCostAttributionService],
  exports: [AgentCostAttributionService],
})
export class AgentCostAttributionModule {}
