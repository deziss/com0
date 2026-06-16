import { Module } from '@nestjs/common';
import { MessageService } from './message.service.js';
import { MessageController } from './message.controller.js';
import { OutboxPublisher } from './outbox/outbox.publisher.js';
import { RabbitProducer } from './producer/rabbit.producer.js';
import { KafkaProducer } from './producer/kafka.producer.js';
import { AttachmentsService } from './attachments.service.js';
import { AttachmentsController } from './attachments.controller.js';
import { TemplateModule } from '../templates/template.module.js';
import { GeoFenceModule } from '../geo-fence/geo-fence.module.js';
import { DlpScannerModule } from '../dlp-scanner/dlp-scanner.module.js';
import { BrandSafetyModule } from '../brand-safety/brand-safety.module.js';
import { ChannelQuotaModule } from '../channel-quota/channel-quota.module.js';
import { WarmupRampModule } from '../warmup-ramp/warmup-ramp.module.js';
import { EngagementScoreModule } from '../engagement-score/engagement-score.module.js';
import { SuppressionModule } from '../suppression/suppression.module.js';
import { DncRegistryModule } from '../dnc-registry/dnc-registry.module.js';
import { QuietHoursModule } from '../quiet-hours/quiet-hours.module.js';
import { EmailScorerModule } from '../email-scorer/email-scorer.module.js';
import { SendTimeModule } from '../send-time/send-time.module.js';
import { AbuseModule } from '../abuse/abuse.module.js';
import { PreferencesModule } from '../preferences/preferences.module.js';
import { DlqModule } from '../dlq/dlq.module.js';

@Module({
  imports: [
    TemplateModule,
    // Safety + capacity gates wired into MessageService.enqueue().
    GeoFenceModule,
    DlpScannerModule,
    BrandSafetyModule,
    ChannelQuotaModule,
    WarmupRampModule,
    EngagementScoreModule,
    SuppressionModule,
    DncRegistryModule,
    QuietHoursModule,
    EmailScorerModule,
    SendTimeModule,
    AbuseModule,
    PreferencesModule,
    DlqModule,
  ],
  controllers: [MessageController, AttachmentsController],
  providers: [MessageService, OutboxPublisher, RabbitProducer, KafkaProducer, AttachmentsService],
  exports: [MessageService, AttachmentsService, RabbitProducer],
})
export class MessagingModule {}
