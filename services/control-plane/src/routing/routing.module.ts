import { Module } from '@nestjs/common';
import { RoutingService } from './routing.service.js';
import { RoutingController } from './routing.controller.js';
import { ResourceVersioningModule } from '../resource-versioning/snapshots.module.js';

@Module({
  imports: [ResourceVersioningModule],
  controllers: [RoutingController],
  providers: [RoutingService],
  exports: [RoutingService],
})
export class RoutingModule {}
