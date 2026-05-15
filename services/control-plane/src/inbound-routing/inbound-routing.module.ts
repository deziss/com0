import { Module } from '@nestjs/common';
import { InboundRoutingService } from './inbound-routing.service.js';
import { InboundRoutingController, InboundRoutingInternalController } from './inbound-routing.controller.js';

@Module({
  controllers: [InboundRoutingController, InboundRoutingInternalController],
  providers: [InboundRoutingService],
  exports: [InboundRoutingService],
})
export class InboundRoutingModule {}
