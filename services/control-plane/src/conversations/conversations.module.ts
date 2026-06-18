import { Module } from '@nestjs/common';
import { ConversationSummaryService } from './summary.service.js';
import { ConversationSummaryController } from './summary.controller.js';
import { SuggestedRepliesService } from './suggested-replies.service.js';
import { SuggestedRepliesController } from './suggested-replies.controller.js';
import { ConversationSearchService } from './search.service.js';
import { ConversationSearchController } from './search.controller.js';
import { ConversationNotesService } from './notes.service.js';
import { ConversationNotesController } from './notes.controller.js';
import { ConversationAutoTaggerService } from './auto-tagger.service.js';
import { ConversationAutoTaggerController } from './auto-tagger.controller.js';
import { ConversationMergeService } from './merge-split.service.js';
import { ConversationMergeController } from './merge-split.controller.js';
import { ConversationExportService } from './export.service.js';
import { ConversationExportController } from './export.controller.js';
import { ReassignmentsService } from './reassignments.service.js';
import { ReassignmentsController, ReassignmentMetricsController } from './reassignments.controller.js';
import { JourneyTimelineModule } from '../journey-timeline/journey-timeline.module.js';
import { WorkflowsModule } from '../workflows/workflows.module.js';

@Module({
  imports: [JourneyTimelineModule, WorkflowsModule],
  controllers: [
    ConversationSummaryController,
    SuggestedRepliesController,
    ConversationSearchController,
    ConversationNotesController,
    ConversationAutoTaggerController,
    ConversationMergeController,
    ConversationExportController,
    ReassignmentsController,
    ReassignmentMetricsController,
  ],
  providers: [
    ConversationSummaryService,
    SuggestedRepliesService,
    ConversationSearchService,
    ConversationNotesService,
    ConversationAutoTaggerService,
    ConversationMergeService,
    ConversationExportService,
    ReassignmentsService,
  ],
  exports: [
    ConversationSummaryService,
    SuggestedRepliesService,
    ConversationSearchService,
    ConversationNotesService,
    ConversationAutoTaggerService,
    ConversationMergeService,
    ConversationExportService,
    ReassignmentsService,
  ],
})
export class ConversationsModule {}
