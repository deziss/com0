import { Module } from '@nestjs/common';
import { ProviderHealthService } from './provider-health.service.js';
import { ProviderHealthController } from './provider-health.controller.js';

@Module({
  controllers: [ProviderHealthController],
  providers: [ProviderHealthService],
  exports: [ProviderHealthService],
})
export class ProviderHealthModule {}
