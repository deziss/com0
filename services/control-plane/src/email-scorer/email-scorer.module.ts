import { Module } from '@nestjs/common';
import { EmailScorerService } from './email-scorer.service.js';
import { EmailScorerController } from './email-scorer.controller.js';

@Module({
  controllers: [EmailScorerController],
  providers: [EmailScorerService],
  exports: [EmailScorerService],
})
export class EmailScorerModule {}
