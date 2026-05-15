import { Module } from '@nestjs/common';
import { InboundClassifierService } from './inbound-classifier.service.js';
import { InboundClassifierController } from './inbound-classifier.controller.js';

@Module({
  controllers: [InboundClassifierController],
  providers: [InboundClassifierService],
  exports: [InboundClassifierService],
})
export class InboundClassifierModule {}
