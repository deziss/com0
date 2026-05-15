import { Module } from '@nestjs/common';
import { CarrierOutagesService } from './carrier-outages.service.js';
import {
  CarrierOutagesAdminController,
  CarrierOutagesPublicController,
  CarrierOutagesInternalController,
} from './carrier-outages.controller.js';

@Module({
  controllers: [
    CarrierOutagesAdminController,
    CarrierOutagesPublicController,
    CarrierOutagesInternalController,
  ],
  providers: [CarrierOutagesService],
  exports: [CarrierOutagesService],
})
export class CarrierOutagesModule {}
