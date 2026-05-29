import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Kafka, Producer, CompressionTypes } from 'kafkajs';

/**
 * Kafka publisher for the analytics + audit + CDC event log. Same outbox row
 * is fanned out to BOTH RabbitMQ (work queue) and Kafka (event log) so that
 * downstream consumers (ClickHouse, OpenSearch, customer streams) can replay
 * history without coupling to the work-queue lifecycle.
 */
@Injectable()
export class KafkaProducer implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(KafkaProducer.name);
  private kafka?: Kafka;
  private producer?: Producer;

  constructor(private readonly cfg: ConfigService) {}

  async onModuleInit() {
    const brokersStr = this.cfg.get<string>('KAFKA_BROKERS');
    if (!brokersStr) {
      this.logger.warn('KAFKA_BROKERS not set — Kafka event log disabled');
      return;
    }
    const brokers = brokersStr.split(',');
    this.kafka = new Kafka({
      clientId: 'com0-control-plane',
      brokers,
      // Limit connection retries so a missing broker doesn't block startup
      retry: { retries: 3, initialRetryTime: 200, maxRetryTime: 5_000 },
    });
    this.producer = this.kafka.producer({
      idempotent: true,
      maxInFlightRequests: 5,
      transactionalId: 'com0-control-plane-producer',
    });
    try {
      await this.producer.connect();
      this.logger.log('Kafka producer connected');
    } catch (err) {
      // Kafka is optional in the dev stack — degrade gracefully.
      this.logger.warn(
        `Kafka producer failed to connect (${(err as Error).message}). ` +
          'Event log will be skipped until Kafka is available.',
      );
      this.producer = undefined;
    }
  }

  async onModuleDestroy() {
    await this.producer?.disconnect().catch(() => undefined);
  }

  async publish(topic: string, key: string, payload: object) {
    if (!this.producer) return;
    await this.producer.send({
      topic,
      compression: CompressionTypes.LZ4,
      messages: [{ key, value: JSON.stringify(payload) }],
    });
  }
}
