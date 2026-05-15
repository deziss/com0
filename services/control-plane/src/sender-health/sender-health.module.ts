import { Module } from '@nestjs/common';
import { SenderHealthService } from './sender-health.service.js';
import { SenderHealthController } from './sender-health.controller.js';

@Module({
  controllers: [SenderHealthController],
  providers: [SenderHealthService],
  exports: [SenderHealthService],
})
export class SenderHealthModule {}
