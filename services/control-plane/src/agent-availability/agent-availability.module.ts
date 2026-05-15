import { Module } from '@nestjs/common';
import { AgentAvailabilityService } from './agent-availability.service.js';
import {
  AgentAvailabilityController,
  ConversationAssignmentController,
  AgentAvailabilityInternalController,
} from './agent-availability.controller.js';

@Module({
  controllers: [
    AgentAvailabilityController,
    ConversationAssignmentController,
    AgentAvailabilityInternalController,
  ],
  providers: [AgentAvailabilityService],
  exports: [AgentAvailabilityService],
})
export class AgentAvailabilityModule {}
