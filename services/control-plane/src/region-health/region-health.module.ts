import { Module } from '@nestjs/common';
import { RegionHealthService } from './region-health.service.js';
import {
  RegionHealthController,
  RegionHealthAdminController,
} from './region-health.controller.js';

@Module({
  controllers: [RegionHealthController, RegionHealthAdminController],
  providers: [RegionHealthService],
  exports: [RegionHealthService],
})
export class RegionHealthModule {}
