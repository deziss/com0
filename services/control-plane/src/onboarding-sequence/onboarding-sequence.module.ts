import { Module } from '@nestjs/common';
import { OnboardingSequenceService } from './onboarding-sequence.service.js';
import { OnboardingSequenceController } from './onboarding-sequence.controller.js';

@Module({
  controllers: [OnboardingSequenceController],
  providers: [OnboardingSequenceService],
  exports: [OnboardingSequenceService],
})
export class OnboardingSequenceModule {}
