// Conversation suggested replies.
//
// Given an open conversation, return 2–4 candidate replies an agent
// can pick + edit. We cache them per (conversation, latest-inbound-id)
// so opening a thread doesn't trigger a fresh LLM call every time —
// only the first viewer pays the latency.

import { Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export interface ReplySuggestion {
  text: string;
  intent: string;
  confidence: number;
  requiresLookup: boolean;
}

export interface SuggestedRepliesResult {
  conversationId: string;
  cachedAt: string;
  basedOnMessageId: string | null;
  suggestions: ReplySuggestion[];
  modelKey: string;
}

const CACHE_TTL_MS = 10 * 60 * 1000;

interface ConvRow {
  id: string;
  channel: string;
  contact_id: string | null;
}

interface MsgRow {
  id: string;
  direction: 'INBOUND' | 'OUTBOUND';
  channel: string;
  subject: string | null;
  body_preview: string | null;
  metadata_json: unknown;
  created_at: Date;
}

@Injectable()
export class SuggestedRepliesService {
  private cache = new Map<string, { result: SuggestedRepliesResult; expiresAt: number }>();

  constructor(private readonly prisma: PrismaService) {}

  async getSuggestions(
    tenantId: string,
    projectId: string,
    conversationId: string,
    opts: { force?: boolean } = {},
  ): Promise<SuggestedRepliesResult> {
    const [conversation] = await this.prisma.$queryRawUnsafe<ConvRow[]>(
      `SELECT id, primary_channel AS channel, contact_id FROM conversations
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND project_id = $3::uuid LIMIT 1`,
      conversationId, tenantId, projectId,
    );
    if (!conversation) throw new NotFoundException('conversation not found');

    const messages = await this.prisma.$queryRawUnsafe<MsgRow[]>(
      `SELECT m.id, m.direction, m.channel, m.subject, m.body_preview, m.metadata_json, m.created_at
       FROM conversation_messages cm
       JOIN messages m ON m.id = cm.message_id
       WHERE cm.conversation_id = $1::uuid
       ORDER BY m.created_at DESC
       LIMIT 30`,
      conversationId,
    );

    const latestInbound = messages.find((m) => m.direction === 'INBOUND');
    const cacheKey = `${conversationId}:${latestInbound?.id ?? 'none'}`;

    if (!opts.force) {
      const hit = this.cache.get(cacheKey);
      if (hit && hit.expiresAt > Date.now()) {
        return hit.result;
      }
    }

    const transcript = messages
      .slice()
      .reverse()
      .map(
        (m) =>
          `[${m.direction === 'INBOUND' ? '<' : '>'}${m.channel}] ${extractText(m.metadata_json, m.body_preview, m.subject)}`,
      )
      .join('\n');

    let result: SuggestedRepliesResult;
    try {
      const ai = await callAiPlane({
        tenantId,
        projectId,
        conversationId,
        channel: conversation.channel,
        transcript,
      });
      result = {
        conversationId,
        cachedAt: new Date().toISOString(),
        basedOnMessageId: latestInbound?.id ?? null,
        suggestions: ai.suggestions,
        modelKey: ai.modelKey,
      };
    } catch (err) {
      result = {
        conversationId,
        cachedAt: new Date().toISOString(),
        basedOnMessageId: latestInbound?.id ?? null,
        suggestions: heuristicFallback(conversation.channel, latestInbound),
        modelKey: 'fallback-heuristic',
      };
      console.warn('suggested-replies: AI plane unavailable', err);
    }

    this.cache.set(cacheKey, { result, expiresAt: Date.now() + CACHE_TTL_MS });
    return result;
  }

  pruneCache(): { dropped: number } {
    const now = Date.now();
    let dropped = 0;
    for (const [k, v] of this.cache) {
      if (v.expiresAt <= now) {
        this.cache.delete(k);
        dropped++;
      }
    }
    return { dropped };
  }

  // Marks an operator's choice — the dashboard calls this when an agent
  // picks a suggestion, so we can re-train the ranker from real selections.
  async recordSelection(
    tenantId: string,
    projectId: string,
    conversationId: string,
    input: { suggestionIndex: number; modelKey: string; sentText: string; editDistance: number },
  ): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO audit_events
         (tenant_id, actor_kind, actor_id, action, resource_type, resource_id,
          outcome, metadata_json, prev_hash, row_hash, occurred_at)
       VALUES ($1,'SYSTEM',NULL,'agent.suggested_reply.selected','Conversation',$2,
               'SUCCESS',$3::jsonb,NULL,$4,now())`,
      tenantId,
      conversationId,
      JSON.stringify({
        projectId,
        suggestionIndex: input.suggestionIndex,
        modelKey: input.modelKey,
        editDistance: input.editDistance,
      }),
      crypto.createHash('sha256').update(`sel:${conversationId}:${Date.now()}`).digest('hex'),
    ).catch(() => {
      // Audit insert may be disabled in dev; degrade silently.
    });
  }
}

// ---------- AI plane bridge --------------------------------------------------

interface AiResponse {
  suggestions: ReplySuggestion[];
  modelKey: string;
}

async function callAiPlane(input: {
  tenantId: string;
  projectId: string;
  conversationId: string;
  channel: string;
  transcript: string;
}): Promise<AiResponse> {
  const url = `${process.env.AI_PLANE_URL ?? 'http://ai-agents:8080'}/conversations/suggested-replies`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!res.ok) throw new Error(`AI plane returned ${res.status}: ${await res.text()}`);
  return (await res.json()) as AiResponse;
}

// ---------- Fallback --------------------------------------------------------

function heuristicFallback(
  channel: string,
  latestInbound: MsgRow | undefined,
): ReplySuggestion[] {
  const isLong = channel === 'EMAIL';
  const acknowledge = isLong
    ? "Thanks for reaching out — I'm looking into this now and will follow up shortly with details."
    : 'Thanks for reaching out, looking into this now.';
  const askMore = isLong
    ? 'To help me dig in faster, can you share the order id or screenshot of what you saw?'
    : 'Can you share the order id?';
  const handoff =
    'Let me bring in a teammate who handles this directly — they\'ll reply within the hour.';

  void latestInbound;
  return [
    { text: acknowledge, intent: 'acknowledge', confidence: 0.4, requiresLookup: false },
    { text: askMore, intent: 'gather_info', confidence: 0.4, requiresLookup: false },
    { text: handoff, intent: 'transfer', confidence: 0.3, requiresLookup: false },
  ];
}

function extractText(metadata: unknown, bodyPreview: string | null, subject: string | null): string {
  if (metadata && typeof metadata === 'object') {
    const obj = metadata as Record<string, unknown>;
    if (typeof obj.text === 'string') return obj.text;
    if (typeof obj.body === 'string') return obj.body;
    if (typeof obj.html === 'string') return (obj.html as string).replace(/<[^>]+>/g, ' ');
  }
  return bodyPreview ?? subject ?? '';
}
