import { Module } from '@nestjs/common';
import { SenderIdentityController } from './sender-identity.controller.js';
import { SenderIdentityService } from './sender-identity.service.js';
import { ProviderConfigService } from './provider.service.js';
import { ChannelService } from './channel.service.js';

@Module({
  controllers: [SenderIdentityController],
  providers: [SenderIdentityService, ProviderConfigService, ChannelService],
  exports: [SenderIdentityService, ProviderConfigService, ChannelService],
})
export class ChannelsModule {}
