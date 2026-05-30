import { Module } from '@nestjs/common';
import { ChannelQuotaService } from './channel-quota.service.js';
import { ChannelQuotaController } from './channel-quota.controller.js';

@Module({
  controllers: [ChannelQuotaController],
  providers: [ChannelQuotaService],
  exports: [ChannelQuotaService],
})
export class ChannelQuotaModule {}
