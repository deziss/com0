import { Injectable, Logger, OnModuleInit, OnModuleDestroy, Inject, Optional } from '@nestjs/common';
import type { PubSub } from 'graphql-subscriptions';
import { PrismaService } from '../../common/prisma.service.js';
import { RabbitProducer } from '../producer/rabbit.producer.js';
import { KafkaProducer } from '../producer/kafka.producer.js';
import { PUB_SUB } from '../../graphql/message.resolver.js';
import { DlqService } from '../../dlq/dlq.service.js';

/**
 * Drains `outbox_records` rows in PENDING state, publishing each to its
 * destination work queue (RabbitMQ) AND the matching Kafka event topic.
 *
 * Polling-based for simplicity in dev. Production replaces this with
 * Debezium → Kafka, where the same Outbox table is the CDC source — the
 * publisher then becomes a Kafka Streams job that fans out to RabbitMQ.
 */
@Injectable()
export class OutboxPublisher implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OutboxPublisher.name);
  private interval?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly rabbit: RabbitProducer,
    private readonly kafka: KafkaProducer,
    private readonly dlq: DlqService,
    @Optional() @Inject(PUB_SUB) private readonly pubsub?: PubSub,
  ) {}

  onModuleInit() {
    if (process.env.COM0_OUTBOX_DISABLED === 'true') {
      this.logger.log('outbox publisher disabled via COM0_OUTBOX_DISABLED');
      return;
    }
    this.interval = setInterval(() => void this.tick(), 500);
  }

  onModuleDestroy() {
    if (this.interval) clearInterval(this.interval);
  }

  private async tick() {
    if (this.running) return;
    this.running = true;
    try {
      const batch = await this.prisma.outboxRecord.findMany({
        where: { status: 'PENDING' },
        orderBy: { createdAt: 'asc' },
        take: 100,
      });
      if (batch.length === 0) return;
      for (const row of batch) {
        try {
          // Routing key: dispatcher queues live under com0.dispatch.* — strip
          // the prefix and use the channel name as the routing key.
          const key = row.topic.startsWith('com0.dispatch.')
            ? row.topic.slice('com0.dispatch.'.length)
            : row.topic;
          // eslint-disable-next-line no-await-in-loop
          await this.rabbit.publish(key, row.payloadJson as object);
          // Mirror to Kafka event log.
          // eslint-disable-next-line no-await-in-loop
          await this.kafka.publish(`com0.events.${row.aggregate}.v1`, row.aggregateId, {
            ...(row.payloadJson as object),
            outboxId: row.id,
            emittedAt: new Date().toISOString(),
          });
          // eslint-disable-next-line no-await-in-loop
          await this.prisma.outboxRecord.update({
            where: { id: row.id },
            data: {
              status: 'PUBLISHED',
              publishedAt: new Date(),
              attempts: { increment: 1 },
            },
          });
          // GraphQL subscription fan-out so the dashboard updates instantly.
          if (this.pubsub && row.aggregate === 'message') {
            // eslint-disable-next-line no-await-in-loop
            const message = await this.prisma.message.findUnique({
              where: { id: row.aggregateId },
            });
            if (message) {
              const safeMessage = {
                ...message,
                costMicrosUsd: message.costMicrosUsd !== null ? Number(message.costMicrosUsd) : null,
              };
              await this.pubsub.publish('message.updated', { projectId: message.projectId, message: safeMessage });
            }
          }
        } catch (err) {
          this.logger.warn(`outbox row ${row.id} publish failed: ${(err as Error).message}`);
          const nextStatus = row.attempts + 1 >= 7 ? 'FAILED' : 'PENDING';
          // eslint-disable-next-line no-await-in-loop
          await this.prisma.outboxRecord.update({
            where: { id: row.id },
            data: {
              attempts: { increment: 1 },
              lastError: (err as Error).message,
              status: nextStatus,
            },
          });
          if (nextStatus === 'FAILED') {
            const payload = row.payloadJson as Record<string, unknown>;
            // eslint-disable-next-line no-await-in-loop
            await this.dlq.recordFailure({
              tenantId: (payload.tenantId as string | undefined) ?? '',
              projectId: (payload.projectId as string | undefined) ?? '',
              channel: row.topic.startsWith('com0.dispatch.')
                ? row.topic.slice('com0.dispatch.'.length)
                : row.topic,
              messageId: row.aggregateId,
              failureReason: (err as Error).message,
              providerErrorMsg: (err as Error).message,
              payloadJson: row.payloadJson,
            }).catch((dlqErr) => {
              this.logger.warn(`dlq record failed for ${row.id}: ${(dlqErr as Error).message}`);
            });
          }
        }
      }
    } catch (err) {
      this.logger.error(`failed to publish outbox batch: ${(err as Error).message}`, (err as Error).stack);
    } finally {
      this.running = false;
    }
  }
}
