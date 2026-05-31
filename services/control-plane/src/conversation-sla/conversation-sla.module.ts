import { Module } from '@nestjs/common';
import { ConversationSlaService } from './conversation-sla.service.js';
import { ConversationSlaController, ConversationSlaInternalController } from './conversation-sla.controller.js';
import { ConversationSlaWorker } from './conversation-sla.worker.js';

@Module({
  controllers: [ConversationSlaController, ConversationSlaInternalController],
  providers: [ConversationSlaService, ConversationSlaWorker],
  exports: [ConversationSlaService],
})
export class ConversationSlaModule {}
