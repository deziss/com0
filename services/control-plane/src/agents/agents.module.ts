import { Module } from '@nestjs/common';
import { AgentController } from './agent.controller.js';
import { AgentService } from './agent.service.js';
import { AgentManagementController } from './agent-management.controller.js';
import { AgentToolController } from './agent-tool.controller.js';
import { AgentEvalController } from './evals/eval.controller.js';
import { AgentEvalService } from './evals/eval.service.js';

@Module({
  controllers: [
    AgentController,
    AgentManagementController,
    AgentToolController,
    AgentEvalController,
  ],
  providers: [AgentService, AgentEvalService],
  exports: [AgentService, AgentEvalService],
})
export class AgentsModule {}
