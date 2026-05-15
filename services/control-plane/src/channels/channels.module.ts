import { Module } from '@nestjs/common';
import { SenderIdentityController } from './sender-identity.controller.js';
import { SenderIdentityService } from './sender-identity.service.js';
import { ProviderConfigService } from './provider.service.js';

@Module({
  controllers: [SenderIdentityController],
  providers: [SenderIdentityService, ProviderConfigService],
  exports: [SenderIdentityService, ProviderConfigService],
})
export class ChannelsModule {}
