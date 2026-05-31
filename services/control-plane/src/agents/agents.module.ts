import { Module } from '@nestjs/common';
import { AgentController } from './agent.controller.js';
import { AgentService } from './agent.service.js';
import { AgentManagementController } from './agent-management.controller.js';
import { AgentToolController } from './agent-tool.controller.js';
import { AgentEvalController } from './evals/eval.controller.js';
import { AgentEvalService } from './evals/eval.service.js';
import { AgentRunCallbackController } from './agent-run-callback.controller.js';
import { AgentCostAttributionModule } from '../agent-cost-attribution/agent-cost-attribution.module.js';
import { DeflectionMetricsModule } from '../deflection-metrics/deflection-metrics.module.js';
import { AgentEvalsModule } from '../agent-evals/agent-evals.module.js';
import { AgentSkillsModule } from '../agent-skills/agent-skills.module.js';
import { ResourceVersioningModule } from '../resource-versioning/snapshots.module.js';

@Module({
  imports: [
    // Producer modules consumed by the AI-plane callback controller.
    AgentCostAttributionModule,
    DeflectionMetricsModule,
    AgentEvalsModule,
    AgentSkillsModule,
    // Rollback insurance for agent prompt/model/tool changes.
    ResourceVersioningModule,
  ],
  controllers: [
    AgentController,
    AgentManagementController,
    AgentToolController,
    AgentEvalController,
    AgentRunCallbackController,
  ],
  providers: [AgentService, AgentEvalService],
  exports: [AgentService, AgentEvalService],
})
export class AgentsModule {}
