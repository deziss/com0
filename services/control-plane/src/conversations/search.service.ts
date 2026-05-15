// Conversation full-text search.
//
// Two-backend pattern that mirrors the rest of the platform:
//
//   • OpenSearch primary — matches on full message bodies + subjects,
//     with channel + status + date filters as bool query clauses.
//   • Postgres fallback — ILIKE over recent messages, scoped by
//     project + last 90 days. Coarser, but never breaks if OS is down.
//
// We return the *conversation*, not the message, with a couple of
// matched message snippets per row so the inbox can render the hit
// without a follow-up call.
//
// The OpenSearch index `com0-conversations-*` is populated by the
// inbound-event-consumer Go service in production. The shape is
// indexed at message-write time so retries don't double-index.

import { Injectable } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';

export type ChannelKind = 'EMAIL' | 'SMS' | 'WHATSAPP' | 'PUSH' | 'VOICE' | 'RCS';

export interface ConversationSearchHit {
  conversationId: string;
  contactId: string | null;
  contactDisplay: string | null;          // best-effort name + identifier
  primaryChannel: ChannelKind;
  state: 'OPEN' | 'PENDING' | 'RESOLVED' | 'ARCHIVED' | string;
  lastMessageAt: string | null;
  snippets: { messageId: string; channel: ChannelKind; preview: string; matchedAt: string }[];
  score: number;
}

export interface SearchOpts {
  query: string;
  channels?: ChannelKind[];
  states?: string[];
  contactId?: string;
  // ISO 8601 — defaults to last 180 days.
  since?: string;
  until?: string;
  limit?: number;
}

@Injectable()
export class ConversationSearchService {
  constructor(private readonly prisma: PrismaService) {}

  async search(
    tenantId: string,
    projectId: string,
    opts: SearchOpts,
  ): Promise<{ hits: ConversationSearchHit[]; backend: 'opensearch' | 'postgres'; tookMs: number }> {
    const start = Date.now();
    try {
      const hits = await this.searchOpenSearch(tenantId, projectId, opts);
      return { hits, backend: 'opensearch', tookMs: Date.now() - start };
    } catch {
      const hits = await this.searchPostgres(tenantId, projectId, opts);
      return { hits, backend: 'postgres', tookMs: Date.now() - start };
    }
  }

  // ---------- OpenSearch -------------------------------------------------

  private async searchOpenSearch(
    tenantId: string,
    projectId: string,
    opts: SearchOpts,
  ): Promise<ConversationSearchHit[]> {
    const base = process.env.OPENSEARCH_URL ?? 'http://opensearch:9200';
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
    const body = {
      size: limit,
      query: {
        bool: {
          must: [
            { term: { 'tenantId.keyword': tenantId } },
            { term: { 'projectId.keyword': projectId } },
            ...(opts.query
              ? [
                  {
                    multi_match: {
                      query: opts.query,
                      fields: ['body^2', 'subject^3', 'contact.email', 'contact.phone'],
                      type: 'best_fields',
                      operator: 'and',
                    },
                  },
                ]
              : []),
            ...(opts.channels?.length
              ? [{ terms: { 'channel.keyword': opts.channels } }]
              : []),
            ...(opts.states?.length
              ? [{ terms: { 'state.keyword': opts.states } }]
              : []),
            ...(opts.contactId ? [{ term: { 'contactId.keyword': opts.contactId } }] : []),
          ],
          filter: [
            {
              range: {
                createdAt: {
                  gte: opts.since ?? new Date(Date.now() - 180 * 24 * 60 * 60 * 1000).toISOString(),
                  ...(opts.until ? { lte: opts.until } : {}),
                },
              },
            },
          ],
        },
      },
      // Group by conversation so we get one row per thread, with a few
      // top hits embedded as inner_hits → the snippets we render.
      collapse: {
        field: 'conversationId.keyword',
        inner_hits: {
          name: 'matches',
          size: 3,
          _source: ['messageId', 'channel', 'body', 'createdAt'],
          highlight: { fields: { body: {} } },
        },
      },
      _source: [
        'conversationId',
        'contactId',
        'contactDisplay',
        'primaryChannel',
        'state',
        'lastMessageAt',
      ],
      sort: [{ _score: 'desc' }, { lastMessageAt: 'desc' }],
    };
    const res = await fetch(`${base}/com0-messages-*/_search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(2_500),
    });
    if (!res.ok) throw new Error(`opensearch ${res.status}`);
    type Hit = {
      _score: number;
      _source: Record<string, unknown>;
      inner_hits: { matches: { hits: { hits: Array<{ _source: Record<string, unknown>; highlight?: { body?: string[] } }> } } };
    };
    const json = (await res.json()) as { hits: { hits: Hit[] } };
    return json.hits.hits.map((h) => ({
      conversationId: String(h._source.conversationId),
      contactId: (h._source.contactId as string | null) ?? null,
      contactDisplay: (h._source.contactDisplay as string | null) ?? null,
      primaryChannel: (h._source.primaryChannel as ChannelKind) ?? 'SMS',
      state: (h._source.state as string) ?? 'OPEN',
      lastMessageAt: (h._source.lastMessageAt as string | null) ?? null,
      score: h._score,
      snippets: (h.inner_hits.matches.hits.hits ?? []).map((m) => ({
        messageId: String(m._source.messageId),
        channel: (m._source.channel as ChannelKind) ?? 'SMS',
        preview: (m.highlight?.body?.[0] ?? String(m._source.body ?? '')).slice(0, 200),
        matchedAt: (m._source.createdAt as string) ?? '',
      })),
    }));
  }

  // ---------- Postgres fallback -----------------------------------------

  private async searchPostgres(
    tenantId: string,
    projectId: string,
    opts: SearchOpts,
  ): Promise<ConversationSearchHit[]> {
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
    const since = opts.since ?? new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();
    const q = opts.query?.trim() ?? '';
    type Row = {
      conversation_id: string;
      contact_id: string | null;
      primary_channel: string;
      state: string;
      last_message_at: Date | null;
      message_id: string;
      channel: string;
      body_preview: string | null;
      created_at: Date;
    };
    const params: unknown[] = [tenantId, projectId, since, limit];
    let textPredicate = '';
    if (q) {
      params.push(`%${q}%`);
      const idx = params.length;
      textPredicate = `AND (
        m.subject ILIKE $${idx} OR
        (m."payloadJson" ->> 'text') ILIKE $${idx} OR
        (m."payloadJson" ->> 'body') ILIKE $${idx}
      )`;
    }
    const channelPredicate = opts.channels?.length
      ? `AND m.channel = ANY($${(params.push(opts.channels), params.length)})`
      : '';
    const statePredicate = opts.states?.length
      ? `AND c.state = ANY($${(params.push(opts.states), params.length)})`
      : '';
    const contactPredicate = opts.contactId
      ? `AND c."contactId" = $${(params.push(opts.contactId), params.length)}::uuid`
      : '';

    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `WITH matches AS (
         SELECT m.id AS message_id, m."conversationId", m.channel, m."createdAt",
                COALESCE(m."payloadJson" ->> 'text', m."payloadJson" ->> 'body', m.subject) AS body_preview
         FROM messages m
         WHERE m."tenantId" = $1::uuid AND m."projectId" = $2::uuid
           AND m."createdAt" >= $3::timestamptz
           ${textPredicate}
           ${channelPredicate}
       )
       SELECT
         c.id AS conversation_id,
         c."contactId" AS contact_id,
         c."primaryChannel" AS primary_channel,
         c.state AS state,
         (SELECT MAX(m2."createdAt") FROM messages m2 WHERE m2."conversationId" = c.id) AS last_message_at,
         m.message_id, m.channel, m.body_preview, m."createdAt" AS created_at
       FROM matches m
       JOIN conversations c ON c.id = m."conversationId"
       WHERE c."tenantId" = $1::uuid
         ${statePredicate}
         ${contactPredicate}
       ORDER BY m."createdAt" DESC
       LIMIT $4`,
      ...params,
    );
    // Group by conversation, taking up to 3 snippets per.
    const grouped = new Map<string, ConversationSearchHit>();
    for (const r of rows) {
      const existing = grouped.get(r.conversation_id);
      const snippet = {
        messageId: r.message_id,
        channel: r.channel as ChannelKind,
        preview: (r.body_preview ?? '').slice(0, 200),
        matchedAt: r.created_at.toISOString(),
      };
      if (existing) {
        if (existing.snippets.length < 3) existing.snippets.push(snippet);
        continue;
      }
      grouped.set(r.conversation_id, {
        conversationId: r.conversation_id,
        contactId: r.contact_id,
        contactDisplay: null,            // populated by a follow-up join in the UI layer
        primaryChannel: r.primary_channel as ChannelKind,
        state: r.state,
        lastMessageAt: r.last_message_at?.toISOString() ?? null,
        score: 1,
        snippets: [snippet],
      });
    }
    return Array.from(grouped.values());
  }
}
