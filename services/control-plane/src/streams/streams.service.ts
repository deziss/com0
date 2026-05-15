// Customer-facing event stream — the pull-based companion to webhooks.
//
// Customers can either receive events via webhook (push) or pull them
// from this API like Stripe's `events` list, with a cursor for resume.
// The same underlying data (MessageEvent, AuditEvent, agent runs) is
// projected into a normalized {id, type, createdAt, data} shape so the
// stream looks the same whether you consume via Pulsar binary, the
// Kafka-on-Pulsar bridge, or this HTTP endpoint.
//
// Cursor encoding: opaque base64 of `<isoTimestamp>|<id>`. Pagination
// is keyset (occurredAt, id) so we don't pay for OFFSET on hot paths.

import { Injectable, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';

export type StreamTopic = 'messages' | 'audit' | 'agent-runs';

export interface StreamEvent {
  id: string;
  type: string;
  topic: StreamTopic;
  createdAt: string;
  data: Record<string, unknown>;
}

export interface StreamPage {
  events: StreamEvent[];
  nextCursor: string | null;
  hasMore: boolean;
}

export interface StreamTopicInfo {
  topic: StreamTopic;
  description: string;
  pulsarTopic: string;        // persistent://com0/<tenant>/<topic>
  kafkaTopic: string;         // KoP bridge view
  retentionDays: number;
  estimatedEventsPerDay: number | null;
}

@Injectable()
export class StreamsService {
  constructor(private readonly prisma: PrismaService) {}

  listTopics(tenantId: string, projectId: string): StreamTopicInfo[] {
    const ns = `${tenantId}.${projectId}`;
    return [
      {
        topic: 'messages',
        description:
          'Every message lifecycle event — created, dispatched, delivered, read, failed, etc. ' +
          'One event per state-change; messages.delivered + messages.read are the most common.',
        pulsarTopic: `persistent://com0/${ns}/messages`,
        kafkaTopic: `com0.${ns}.messages`,
        retentionDays: 7,
        estimatedEventsPerDay: null,
      },
      {
        topic: 'audit',
        description:
          'Tenant audit log — control-plane writes (template edited, key rotated, member invited). ' +
          'Hash-chained; great for SIEM ingestion.',
        pulsarTopic: `persistent://com0/${ns}/audit`,
        kafkaTopic: `com0.${ns}.audit`,
        retentionDays: 365,
        estimatedEventsPerDay: null,
      },
      {
        topic: 'agent-runs',
        description:
          'AI agent run telemetry — start, tool call, finish. Powers your own observability + ' +
          'eval pipelines without scraping the dashboard.',
        pulsarTopic: `persistent://com0/${ns}/agent-runs`,
        kafkaTopic: `com0.${ns}.agent-runs`,
        retentionDays: 30,
        estimatedEventsPerDay: null,
      },
    ];
  }

  connectionInfo(tenantId: string, projectId: string) {
    const pulsarHost = process.env.PULSAR_PUBLIC_URL ?? 'pulsar+ssl://stream.com0.dev:6651';
    const kafkaBootstrap = process.env.PULSAR_KOP_PUBLIC_URL ?? 'stream.com0.dev:9093';
    const ns = `${tenantId}.${projectId}`;
    return {
      pulsar: {
        serviceUrl: pulsarHost,
        tenant: 'com0',
        namespace: ns,
        topicPrefix: `persistent://com0/${ns}/`,
        authentication: 'token (issued via /v1/tenants/:id/streams/credentials)',
      },
      kafkaBridge: {
        bootstrapServers: kafkaBootstrap,
        securityProtocol: 'SASL_SSL',
        saslMechanism: 'PLAIN',
        topicPrefix: `com0.${ns}.`,
        usernameNote: 'Use your project API key as username; secret as SASL password.',
      },
      http: {
        listEvents: `/v1/tenants/${tenantId}/projects/${projectId}/streams/events`,
        sse: `/v1/tenants/${tenantId}/projects/${projectId}/streams/sse`,
      },
    };
  }

  async list(
    tenantId: string,
    projectId: string,
    opts: { topic: StreamTopic; cursor?: string | null; limit?: number; types?: string[] },
  ): Promise<StreamPage> {
    const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
    const cursor = opts.cursor ? this.decodeCursor(opts.cursor) : null;

    if (opts.topic === 'messages') {
      const rows = await this.prisma.messageEvent.findMany({
        where: {
          message: { tenantId, projectId },
          ...(cursor
            ? {
                OR: [
                  { occurredAt: { lt: cursor.t } },
                  { occurredAt: cursor.t, id: { lt: cursor.id } },
                ],
              }
            : {}),
          ...(opts.types?.length
            ? { kind: { in: opts.types as never } }
            : {}),
        },
        include: {
          message: {
            select: {
              id: true,
              channel: true,
              direction: true,
              status: true,
              providerKind: true,
              providerMessageId: true,
              toIdentifier: true,
              fromIdentifier: true,
              templateVersionId: true,
            },
          },
        },
        orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
        take: limit + 1,
      });
      return this.toPage(rows.slice(0, limit), rows.length > limit, (e) => ({
        id: e.id,
        type: `messages.${String(e.kind).toLowerCase()}`,
        topic: 'messages',
        createdAt: e.occurredAt.toISOString(),
        data: {
          messageId: e.messageId,
          source: e.source,
          details: e.detailsJson ?? null,
          message: e.message,
        },
      }), (e) => ({ t: e.occurredAt, id: e.id }));
    }

    if (opts.topic === 'audit') {
      const rows = await this.prisma.auditEvent.findMany({
        where: {
          tenantId,
          ...(cursor
            ? {
                OR: [
                  { occurredAt: { lt: cursor.t } },
                  { occurredAt: cursor.t, id: { lt: cursor.id } },
                ],
              }
            : {}),
          ...(opts.types?.length ? { action: { in: opts.types } } : {}),
        },
        orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
        take: limit + 1,
      });
      return this.toPage(rows.slice(0, limit), rows.length > limit, (e) => ({
        id: e.id,
        type: `audit.${e.action}`,
        topic: 'audit',
        createdAt: e.occurredAt.toISOString(),
        data: {
          actorId: e.actorId,
          actorKind: e.actorKind,
          resourceType: e.resourceType,
          resourceId: e.resourceId,
          metadata: e.metadataJson ?? null,
          hash: e.rowHash,
        },
      }), (e) => ({ t: e.occurredAt, id: e.id }));
    }

    if (opts.topic === 'agent-runs') {
      const rows = await this.prisma.agentRun
        .findMany({
          where: {
            agent: { tenantId, projectId },
            ...(cursor
              ? {
                  OR: [
                    { startedAt: { lt: cursor.t } },
                    { startedAt: cursor.t, id: { lt: cursor.id } },
                  ],
                }
              : {}),
          },
          select: {
            id: true,
            agentId: true,
            startedAt: true,
            finishedAt: true,
            status: true,
            inputJson: true,
            outputJson: true,
            costMicrosUsd: true,
          },
          orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
          take: limit + 1,
        })
        .catch(() => []);
      return this.toPage(rows.slice(0, limit), rows.length > limit, (e) => ({
        id: e.id,
        type: `agent-runs.${String(e.status).toLowerCase()}`,
        topic: 'agent-runs',
        createdAt: e.startedAt.toISOString(),
        data: {
          agentId: e.agentId,
          startedAt: e.startedAt.toISOString(),
          finishedAt: e.finishedAt?.toISOString() ?? null,
          input: e.inputJson ?? null,
          output: e.outputJson ?? null,
          costMicrosUsd: e.costMicrosUsd ? Number(e.costMicrosUsd) : null,
        },
      }), (e) => ({ t: e.startedAt, id: e.id }));
    }

    throw new BadRequestException(`unknown topic: ${opts.topic}`);
  }

  private toPage<T>(
    rows: T[],
    hasMore: boolean,
    project: (r: T) => StreamEvent,
    cursorOf: (r: T) => { t: Date; id: string },
  ): StreamPage {
    const events = rows.map(project);
    const last = rows[rows.length - 1];
    const nextCursor = hasMore && last ? this.encodeCursor(cursorOf(last)) : null;
    return { events, nextCursor, hasMore };
  }

  private encodeCursor(c: { t: Date; id: string }): string {
    return Buffer.from(`${c.t.toISOString()}|${c.id}`, 'utf8').toString('base64url');
  }

  private decodeCursor(c: string): { t: Date; id: string } {
    try {
      const [iso, id] = Buffer.from(c, 'base64url').toString('utf8').split('|');
      const t = new Date(iso);
      if (Number.isNaN(t.getTime()) || !id) throw new Error('bad cursor');
      return { t, id };
    } catch {
      throw new BadRequestException('invalid cursor');
    }
  }
}
