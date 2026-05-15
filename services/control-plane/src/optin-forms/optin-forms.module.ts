import { Module } from '@nestjs/common';
import { OptinFormsService } from './optin-forms.service.js';
import {
  OptinFormsController,
  OptinFormsPublicController,
  OptinFormsInternalController,
} from './optin-forms.controller.js';

@Module({
  controllers: [OptinFormsController, OptinFormsPublicController, OptinFormsInternalController],
  providers: [OptinFormsService],
  exports: [OptinFormsService],
})
export class OptinFormsModule {}
