import type { HttpClient } from '../internal/http.js';

export type Channel =
  | 'EMAIL' | 'SMS' | 'WHATSAPP' | 'RCS' | 'VOICE' | 'PUSH' | 'IN_APP'
  | 'INSTAGRAM' | 'MESSENGER' | 'TELEGRAM' | 'LINE' | 'X_DM' | 'DISCORD' | 'SLACK_DM';

export type MessageStatus =
  | 'QUEUED' | 'SCHEDULED' | 'DISPATCHING' | 'SENT_TO_PROVIDER'
  | 'DELIVERED' | 'READ' | 'CLICKED' | 'FAILED' | 'EXPIRED' | 'CANCELLED'
  | 'RECEIVED' | 'PROCESSED';

export interface Message {
  id: string;
  channel: Channel;
  status: MessageStatus;
  to: string;
  from?: string;
  subject?: string;
  createdAt: string;
  updatedAt: string;
  deliveredAt?: string;
  cost?: { micros: string; currency: string };
}

export interface SendMessageInput {
  channel: Channel;
  to: string;
  from?: string;
  templateId?: string;
  templateVariables?: Record<string, unknown>;
  body?: Record<string, unknown>;
  scheduledFor?: Date | string;
  contactId?: string;
  metadata?: Record<string, unknown>;
  /** Idempotency key (also accepted at the top-level options object). */
  idempotencyKey?: string;
}

export class MessagesResource {
  constructor(private readonly http: HttpClient) {}

  async send(input: SendMessageInput): Promise<Message> {
    const { idempotencyKey, scheduledFor, ...rest } = input;
    const body = {
      ...rest,
      scheduledFor:
        scheduledFor instanceof Date ? scheduledFor.toISOString() : scheduledFor,
    };
    return this.http.request<Message>({
      method: 'POST',
      path: '/v1/messages',
      body,
      idempotencyKey,
    });
  }

  /** Send up to 10 000 messages in one request. */
  async sendBatch(messages: SendMessageInput[]): Promise<{
    count: number;
    results: Array<{ ok: boolean; id?: string; error?: string }>;
  }> {
    return this.http.request({
      method: 'POST',
      path: '/v1/messages/batch',
      body: { messages },
    });
  }

  async get(id: string): Promise<Message> {
    return this.http.request<Message>({ method: 'GET', path: `/v1/messages/${encodeURIComponent(id)}` });
  }

  async cancel(id: string, reason?: string): Promise<{ cancelled: boolean }> {
    return this.http.request({
      method: 'POST',
      path: `/v1/messages/${encodeURIComponent(id)}/cancel`,
      body: { reason },
    });
  }
}
