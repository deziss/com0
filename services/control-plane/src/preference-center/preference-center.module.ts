import { Module } from '@nestjs/common';
import { PreferenceCenterService } from './preference-center.service.js';
import {
  PreferenceCenterController,
  PreferenceCenterPublicController,
} from './preference-center.controller.js';

@Module({
  controllers: [PreferenceCenterController, PreferenceCenterPublicController],
  providers: [PreferenceCenterService],
  exports: [PreferenceCenterService],
})
export class PreferenceCenterModule {}
