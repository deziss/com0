import { Module } from '@nestjs/common';
import { RegionFailoverService } from './region-failover.service.js';
import { RegionFailoverController } from './region-failover.controller.js';

@Module({
  controllers: [RegionFailoverController],
  providers: [RegionFailoverService],
  exports: [RegionFailoverService],
})
export class RegionFailoverModule {}
