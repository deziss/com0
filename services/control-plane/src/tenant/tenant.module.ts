import { Module } from '@nestjs/common';
import { TenantService } from './tenant.service.js';
import { TenantController } from './tenant.controller.js';
import { TrialConversionModule } from '../trial-conversion/trial-conversion.module.js';
import { OnboardingSequenceModule } from '../onboarding-sequence/onboarding-sequence.module.js';

@Module({
  imports: [
    // Producers fired by tenant.create() to kick off the growth funnel.
    TrialConversionModule,
    OnboardingSequenceModule,
  ],
  providers: [TenantService],
  controllers: [TenantController],
  exports: [TenantService],
})
export class TenantModule {}
