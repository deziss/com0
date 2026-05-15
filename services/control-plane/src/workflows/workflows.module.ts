import { Module } from '@nestjs/common';
import { WorkflowController } from './workflow.controller.js';
import { WorkflowTemplateLibraryService } from './templates/library.service.js';
import { WorkflowTemplateLibraryController } from './templates/library.controller.js';
import { WorkflowRunsService } from './runs/runs.service.js';
import { WorkflowRunsController } from './runs/runs.controller.js';

@Module({
  controllers: [WorkflowController, WorkflowTemplateLibraryController, WorkflowRunsController],
  providers: [WorkflowTemplateLibraryService, WorkflowRunsService],
  exports: [WorkflowTemplateLibraryService, WorkflowRunsService],
})
export class WorkflowsModule {}
