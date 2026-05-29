import { Module } from '@nestjs/common';
import { PricingSimulatorService } from './pricing-simulator.service.js';
import {
  PricingSimulatorPublicController,
  PricingSimulatorController,
  PricingSimulatorAdminController,
} from './pricing-simulator.controller.js';

@Module({
  controllers: [
    PricingSimulatorPublicController,
    PricingSimulatorController,
    PricingSimulatorAdminController,
  ],
  providers: [PricingSimulatorService],
  exports: [PricingSimulatorService],
})
export class PricingSimulatorModule {}
