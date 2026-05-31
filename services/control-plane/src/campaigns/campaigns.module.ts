import { Module, forwardRef } from '@nestjs/common';
import { CampaignsService } from './campaigns.service.js';
import { CampaignsController, CampaignsInternalController } from './campaigns.controller.js';
import { MessagingModule } from '../messaging/messaging.module.js';

@Module({
  imports: [forwardRef(() => MessagingModule)],
  controllers: [CampaignsController, CampaignsInternalController],
  providers: [CampaignsService],
  exports: [CampaignsService],
})
export class CampaignsModule {}
