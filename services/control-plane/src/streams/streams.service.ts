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
      type MeRow = {
        id: string; kind: string; message_id: string; source: string | null;
        details_json: unknown; occurred_at: Date;
        msg_id: string; channel: string; direction: string; status: string;
        provider_kind: string | null; provider_message_id: string | null;
        to_identifier: string | null; from_identifier: string | null;
        template_version_id: string | null;
      };
      const params: unknown[] = [tenantId, projectId, limit + 1];
      const where: string[] = [`m.tenant_id = $1::uuid`, `m.project_id = $2::uuid`];
      if (cursor) {
        params.push(cursor.t, cursor.id);
        where.push(`(me.occurred_at < $${params.length - 1}::timestamptz
                     OR (me.occurred_at = $${params.length - 1}::timestamptz
                         AND me.id < $${params.length}::uuid))`);
      }
      if (opts.types?.length) {
        params.push(opts.types);
        where.push(`me.kind = ANY($${params.length}::text[])`);
      }
      const rows = await this.prisma.$queryRawUnsafe<MeRow[]>(
        `SELECT me.id, me.kind, me.message_id, me.source, me.details_json, me.occurred_at,
                m.id AS msg_id, m.channel, m.direction, m.status, m.provider_kind,
                m.provider_message_id, m.to_identifier, m.from_identifier, m.template_version_id
         FROM message_events me
         JOIN messages m ON m.id = me.message_id
         WHERE m.tenant_id = $1::uuid AND m.project_id = $2::uuid
         ${where.length > 2 ? ' AND ' + where.slice(2).join(' AND ') : ''}
         ORDER BY me.occurred_at DESC, me.id DESC
         LIMIT $3`,
        ...params,
      );
      return this.toPage(rows.slice(0, limit), rows.length > limit, (e) => ({
        id: e.id,
        type: `messages.${String(e.kind).toLowerCase()}`,
        topic: 'messages',
        createdAt: e.occurred_at.toISOString(),
        data: {
          messageId: e.message_id,
          source: e.source,
          details: e.details_json ?? null,
          message: {
            id: e.msg_id,
            channel: e.channel,
            direction: e.direction,
            status: e.status,
            providerKind: e.provider_kind,
            providerMessageId: e.provider_message_id,
            toIdentifier: e.to_identifier,
            fromIdentifier: e.from_identifier,
            templateVersionId: e.template_version_id,
          },
        },
      }), (e) => ({ t: e.occurred_at, id: e.id }));
    }

    if (opts.topic === 'audit') {
      type AeRow = {
        id: string; action: string; resource_type: string; resource_id: string | null;
        actor_id: string | null; actor_kind: string;
        metadata_json: unknown; row_hash: string; occurred_at: Date;
      };
      const params: unknown[] = [tenantId, limit + 1];
      const where: string[] = [`tenant_id = $1::uuid`];
      if (cursor) {
        params.push(cursor.t, cursor.id);
        where.push(`(occurred_at < $${params.length - 1}::timestamptz
                     OR (occurred_at = $${params.length - 1}::timestamptz
                         AND id < $${params.length}::uuid))`);
      }
      if (opts.types?.length) {
        params.push(opts.types);
        where.push(`action = ANY($${params.length}::text[])`);
      }
      const rows = await this.prisma.$queryRawUnsafe<AeRow[]>(
        `SELECT id, action, resource_type, resource_id, actor_id, actor_kind,
                metadata_json, row_hash, occurred_at
         FROM audit_events
         WHERE tenant_id = $1::uuid
         ${where.length > 1 ? ' AND ' + where.slice(1).join(' AND ') : ''}
         ORDER BY occurred_at DESC, id DESC
         LIMIT $2`,
        ...params,
      );
      return this.toPage(rows.slice(0, limit), rows.length > limit, (e) => ({
        id: e.id,
        type: `audit.${e.action}`,
        topic: 'audit',
        createdAt: e.occurred_at.toISOString(),
        data: {
          actorId: e.actor_id,
          actorKind: e.actor_kind,
          resourceType: e.resource_type,
          resourceId: e.resource_id,
          metadata: e.metadata_json ?? null,
          hash: e.row_hash,
        },
      }), (e) => ({ t: e.occurred_at, id: e.id }));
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
