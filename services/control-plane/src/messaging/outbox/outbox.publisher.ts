import { Injectable, Logger, OnModuleInit, OnModuleDestroy, Inject, Optional } from '@nestjs/common';
import type { PubSub } from 'graphql-subscriptions';
import { PrismaService } from '../../common/prisma.service.js';
import { RabbitProducer } from '../producer/rabbit.producer.js';
import { KafkaProducer } from '../producer/kafka.producer.js';
import { PUB_SUB } from '../../graphql/message.resolver.js';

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
      type OutboxRow = {
        id: string;
        topic: string;
        aggregate: string;
        aggregate_id: string;
        payload_json: unknown;
        attempts: number;
      };
      const batch = await this.prisma.$queryRawUnsafe<OutboxRow[]>(
        `SELECT id, topic, aggregate, aggregate_id, payload_json, attempts
         FROM outbox_records
         WHERE status = 'PENDING'
         ORDER BY created_at ASC
         LIMIT 100`,
      );
      if (batch.length === 0) return;
      for (const row of batch) {
        try {
          // Routing key: dispatcher queues live under com0.dispatch.* — strip
          // the prefix and use the channel name as the routing key.
          const key = row.topic.startsWith('com0.dispatch.')
            ? row.topic.slice('com0.dispatch.'.length)
            : row.topic;
          // eslint-disable-next-line no-await-in-loop
          await this.rabbit.publish(key, row.payload_json as object);
          // Mirror to Kafka event log.
          // eslint-disable-next-line no-await-in-loop
          await this.kafka.publish(`com0.events.${row.aggregate}.v1`, row.aggregate_id, {
            ...(row.payload_json as object),
            outboxId: row.id,
            emittedAt: new Date().toISOString(),
          });
          // eslint-disable-next-line no-await-in-loop
          await this.prisma.$executeRawUnsafe(
            `UPDATE outbox_records
             SET status = 'PUBLISHED', published_at = now(), attempts = attempts + 1, updated_at = now()
             WHERE id = $1::uuid`,
            row.id,
          );
          // GraphQL subscription fan-out so the dashboard updates instantly.
          if (this.pubsub && row.aggregate === 'message') {
            // eslint-disable-next-line no-await-in-loop
            const msgRows = await this.prisma.$queryRawUnsafe<{ project_id: string }[]>(
              `SELECT * FROM messages WHERE id = $1::uuid LIMIT 1`,
              row.aggregate_id,
            );
            const message = msgRows[0];
            if (message) {
              await this.pubsub.publish('message.updated', { projectId: message.project_id, message });
            }
          }
        } catch (err) {
          this.logger.warn(`outbox row ${row.id} publish failed: ${(err as Error).message}`);
          // eslint-disable-next-line no-await-in-loop
          await this.prisma.$executeRawUnsafe(
            `UPDATE outbox_records
             SET attempts = attempts + 1,
                 last_error = $2,
                 status = CASE WHEN attempts >= 7 THEN 'FAILED' ELSE 'PENDING' END,
                 updated_at = now()
             WHERE id = $1::uuid`,
            row.id,
            (err as Error).message,
          );
        }
      }
    } finally {
      this.running = false;
    }
  }
}
