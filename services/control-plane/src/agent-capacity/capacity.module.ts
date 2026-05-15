import { Module } from '@nestjs/common';
import { AgentCapacityService } from './capacity.service.js';
import { AgentCapacityController } from './capacity.controller.js';

@Module({
  controllers: [AgentCapacityController],
  providers: [AgentCapacityService],
  exports: [AgentCapacityService],
})
export class AgentCapacityModule {}
