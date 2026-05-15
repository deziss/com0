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
      this.logger.warn('KAFKA_BROKERS not set; skipping event log publisher');
      return;
    }
    const brokers = brokersStr.split(',');
    this.kafka = new Kafka({
      clientId: 'com0-control-plane',
      brokers,
      retry: { retries: 8, initialRetryTime: 200, maxRetryTime: 30_000 },
    });
    this.producer = this.kafka.producer({
      idempotent: true,
      maxInFlightRequests: 5,
      transactionalId: 'com0-control-plane-producer',
    });
    await this.producer.connect();
    this.logger.log('kafka producer connected');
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
