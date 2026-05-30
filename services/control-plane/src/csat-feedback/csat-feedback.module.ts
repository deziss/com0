import { Module } from '@nestjs/common';
import { CsatFeedbackService } from './csat-feedback.service.js';
import { CsatFeedbackController } from './csat-feedback.controller.js';

@Module({
  controllers: [CsatFeedbackController],
  providers: [CsatFeedbackService],
  exports: [CsatFeedbackService],
})
export class CsatFeedbackModule {}
