import { Module } from '@nestjs/common';
import { ProviderFailoverService } from './provider-failover.service.js';
import { ProviderFailoverController, ProviderFailoverInternalController } from './provider-failover.controller.js';

@Module({
  controllers: [ProviderFailoverController, ProviderFailoverInternalController],
  providers: [ProviderFailoverService],
  exports: [ProviderFailoverService],
})
export class ProviderFailoverModule {}
