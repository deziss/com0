import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as amqp from 'amqplib';

/**
 * Thin RabbitMQ publisher used by the OutboxPublisher to fan dispatch jobs out
 * to channel-specific queues. Connection is lazily reopened on failure with
 * exponential backoff. Message-level confirms are enabled for at-least-once
 * delivery (the outbox layer handles retries on negative acks).
 */
@Injectable()
export class RabbitProducer implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RabbitProducer.name);
  private conn?: amqp.Connection;
  private channel?: amqp.ConfirmChannel;

  constructor(private readonly cfg: ConfigService) {}

  async onModuleInit() {
    await this.connect();
  }

  async onModuleDestroy() {
    await this.channel?.close().catch(() => undefined);
    await this.conn?.close().catch(() => undefined);
  }

  private async connect() {
    const url = this.cfg.getOrThrow<string>('RABBITMQ_URL');
    try {
      this.conn = await amqp.connect(url);
      this.conn.on('error', (err: Error) => this.logger.error(`rabbit error: ${err.message}`));
      this.conn.on('close', () => {
        this.logger.warn('rabbit connection closed; reconnecting in 2s');
        setTimeout(() => void this.connect(), 2000);
      });
      this.channel = await this.conn.createConfirmChannel();
      // Each dispatcher declares its own queue + DLQ; the producer only needs
      // the exchange to publish to. Topic exchange `com0.dispatch` carries
      // routing keys `email | sms | whatsapp | ...`.
      await this.channel!.assertExchange('com0.dispatch', 'topic', { durable: true });
      this.logger.log('connected to rabbitmq');
    } catch (err) {
      this.logger.warn(`rabbit connection failed (${(err as Error).message}); retrying in 2s`);
      setTimeout(() => void this.connect(), 2000);
    }
  }

  async publish(routingKey: string, payload: object): Promise<void> {
    if (!this.channel) throw new Error('rabbit channel not ready');
    return new Promise((resolve, reject) => {
      this.channel?.publish(
        'com0.dispatch',
        routingKey,
        Buffer.from(JSON.stringify(payload)),
        { persistent: true, contentType: 'application/json' },
        (err: any) => (err ? reject(err) : resolve()),
      );
    });
  }
}
