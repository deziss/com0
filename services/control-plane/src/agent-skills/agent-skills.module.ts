import { Module } from '@nestjs/common';
import { AgentSkillsService } from './agent-skills.service.js';
import {
  AgentSkillsController,
  AgentSkillsAdminController,
} from './agent-skills.controller.js';

@Module({
  controllers: [AgentSkillsController, AgentSkillsAdminController],
  providers: [AgentSkillsService],
  exports: [AgentSkillsService],
})
export class AgentSkillsModule {}
