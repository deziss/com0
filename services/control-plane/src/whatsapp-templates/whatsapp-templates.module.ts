import { Module } from '@nestjs/common';
import { WhatsAppTemplatesService } from './whatsapp-templates.service.js';
import { WhatsAppTemplatesController } from './whatsapp-templates.controller.js';

@Module({
  controllers: [WhatsAppTemplatesController],
  providers: [WhatsAppTemplatesService],
  exports: [WhatsAppTemplatesService],
})
export class WhatsAppTemplatesModule {}
