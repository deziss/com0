import { Module } from '@nestjs/common';
import { ContactTimelineService } from './contact-timeline.service.js';
import {
  ContactTimelineController,
  ContactTimelineProjectController,
  ContactTimelineInternalController,
} from './contact-timeline.controller.js';

@Module({
  controllers: [
    ContactTimelineController,
    ContactTimelineProjectController,
    ContactTimelineInternalController,
  ],
  providers: [ContactTimelineService],
  exports: [ContactTimelineService],
})
export class ContactTimelineModule {}
