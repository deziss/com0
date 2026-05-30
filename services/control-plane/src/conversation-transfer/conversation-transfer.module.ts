import { Module } from '@nestjs/common';
import { ConversationTransferService } from './conversation-transfer.service.js';
import { ConversationTransferController } from './conversation-transfer.controller.js';

@Module({
  controllers: [ConversationTransferController],
  providers: [ConversationTransferService],
  exports: [ConversationTransferService],
})
export class ConversationTransferModule {}
