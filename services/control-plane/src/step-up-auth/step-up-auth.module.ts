import { Module } from '@nestjs/common';
import { StepUpAuthService } from './step-up-auth.service.js';
import { StepUpAuthController } from './step-up-auth.controller.js';

@Module({
  controllers: [StepUpAuthController],
  providers: [StepUpAuthService],
  exports: [StepUpAuthService],
})
export class StepUpAuthModule {}
