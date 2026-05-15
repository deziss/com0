import { Module } from '@nestjs/common';
import { IncidentsService } from './incidents.service.js';
import { AdminStatusController, PublicStatusController } from './incidents.controller.js';
import { PostmortemService } from './postmortem.service.js';
import { PostmortemController } from './postmortem.controller.js';

@Module({
  controllers: [PublicStatusController, AdminStatusController, PostmortemController],
  providers: [IncidentsService, PostmortemService],
  exports: [IncidentsService, PostmortemService],
})
export class StatusModule {}
