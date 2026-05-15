import { Module } from '@nestjs/common';
import { ConversationSlaService } from './conversation-sla.service.js';
import { ConversationSlaController, ConversationSlaInternalController } from './conversation-sla.controller.js';

@Module({
  controllers: [ConversationSlaController, ConversationSlaInternalController],
  providers: [ConversationSlaService],
  exports: [ConversationSlaService],
})
export class ConversationSlaModule {}
