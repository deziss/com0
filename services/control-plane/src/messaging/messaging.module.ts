import { Module } from '@nestjs/common';
import { MessageService } from './message.service.js';
import { MessageController } from './message.controller.js';
import { OutboxPublisher } from './outbox/outbox.publisher.js';
import { RabbitProducer } from './producer/rabbit.producer.js';
import { KafkaProducer } from './producer/kafka.producer.js';
import { AttachmentsService } from './attachments.service.js';
import { AttachmentsController } from './attachments.controller.js';
import { TemplateModule } from '../templates/template.module.js';

@Module({
  imports: [TemplateModule],
  controllers: [MessageController, AttachmentsController],
  providers: [MessageService, OutboxPublisher, RabbitProducer, KafkaProducer, AttachmentsService],
  exports: [MessageService, AttachmentsService],
})
export class MessagingModule {}
