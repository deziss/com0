import { Module } from '@nestjs/common';
import { CarrierOutagesService } from './carrier-outages.service.js';
import {
  CarrierOutagesAdminController,
  CarrierOutagesPublicController,
  CarrierOutagesInternalController,
} from './carrier-outages.controller.js';
import { ProviderFailoverModule } from '../provider-failover/provider-failover.module.js';

@Module({
  imports: [ProviderFailoverModule],
  controllers: [
    CarrierOutagesAdminController,
    CarrierOutagesPublicController,
    CarrierOutagesInternalController,
  ],
  providers: [CarrierOutagesService],
  exports: [CarrierOutagesService],
})
export class CarrierOutagesModule {}
