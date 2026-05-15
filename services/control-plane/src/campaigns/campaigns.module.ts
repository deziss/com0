import { Module } from '@nestjs/common';
import { CampaignsService } from './campaigns.service.js';
import { CampaignsController, CampaignsInternalController } from './campaigns.controller.js';

@Module({
  controllers: [CampaignsController, CampaignsInternalController],
  providers: [CampaignsService],
  exports: [CampaignsService],
})
export class CampaignsModule {}
