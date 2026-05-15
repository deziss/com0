import { Module } from '@nestjs/common';
import { VerifyService } from './verify.service.js';
import { VerifyController } from './verify.controller.js';
import { StepUpService } from './step-up.service.js';
import { StepUpController } from './step-up.controller.js';

@Module({
  controllers: [VerifyController, StepUpController],
  providers: [VerifyService, StepUpService],
  exports: [VerifyService, StepUpService],
})
export class VerifyModule {}
