import { Module } from '@nestjs/common';
import { InboundObserverController } from './inbound-observer.controller.js';
import { InboundClassifierModule } from '../inbound-classifier/inbound-classifier.module.js';
import { JourneyTimelineModule } from '../journey-timeline/journey-timeline.module.js';
import { CsatFeedbackModule } from '../csat-feedback/csat-feedback.module.js';
import { InboxSnoozeModule } from '../inbox-snooze/inbox-snooze.module.js';
import { OutOfOfficeModule } from '../out-of-office/out-of-office.module.js';
import { ConsentModule } from '../consent/consent.module.js';
import { SuppressionModule } from '../suppression/suppression.module.js';
import { WorkflowsModule } from '../workflows/workflows.module.js';

@Module({
  imports: [
    InboundClassifierModule,
    JourneyTimelineModule,
    CsatFeedbackModule,
    InboxSnoozeModule,
    OutOfOfficeModule,
    ConsentModule,
    SuppressionModule,
    WorkflowsModule,
  ],
  controllers: [InboundObserverController],
})
export class InboundObserverModule {}
