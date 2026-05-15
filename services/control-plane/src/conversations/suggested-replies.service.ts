// Conversation suggested replies.
//
// Given an open conversation, return 2–4 candidate replies an agent
// can pick + edit. We cache them per (conversation, latest-inbound-id)
// so opening a thread doesn't trigger a fresh LLM call every time —
// only the first viewer pays the latency.
//
// Each suggestion has:
//
//   • text          — the reply itself (channel-appropriate length)
//   • intent        — short label ("apology", "transfer to human", "answer")
//   • confidence    — 0..1 from the model
//   • requiresLookup — if true, the suggestion mentions data we couldn't
//                     verify, and the operator should validate before sending
//
// We delegate the actual generation to the AI plane; this service is
// orchestration + caching + a heuristic fallback so the UI always has
// something to show.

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
  basedOnMessageId: string | null;     // the latest inbound used as context
  suggestions: ReplySuggestion[];
  modelKey: string;
}

const CACHE_TTL_MS = 10 * 60 * 1000;    // 10 minutes

@Injectable()
export class SuggestedRepliesService {
  // In-process cache keyed by (conversationId, latestInboundId). Survives
  // across HTTP requests on a single pod; in a multi-pod world the
  // duplicate work cost is bounded by the agent inbox seat count, which
  // is small. Worth promoting to Redis later — not now.
  private cache = new Map<string, { result: SuggestedRepliesResult; expiresAt: number }>();

  constructor(private readonly prisma: PrismaService) {}

  async getSuggestions(
    tenantId: string,
    projectId: string,
    conversationId: string,
    opts: { force?: boolean } = {},
  ): Promise<SuggestedRepliesResult> {
    const conversation = await this.prisma.conversation.findFirst({
      where: { id: conversationId, tenantId, projectId },
      select: { id: true, primaryChannel: true, contactId: true },
    });
    if (!conversation) throw new NotFoundException('conversation not found');

    const messages = await this.prisma.message.findMany({
      where: { conversationId },
      orderBy: { createdAt: 'desc' },
      take: 30,
      select: {
        id: true,
        direction: true,
        channel: true,
        renderedJson: true,
        payloadJson: true,
        subject: true,
        createdAt: true,
      },
    });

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
          `[${m.direction === 'INBOUND' ? '<' : '>'}${m.channel}] ${extractText(m.renderedJson, m.payloadJson, m.subject)}`,
      )
      .join('\n');

    let result: SuggestedRepliesResult;
    try {
      const ai = await callAiPlane({
        tenantId,
        projectId,
        conversationId,
        channel: conversation.primaryChannel,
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
        suggestions: heuristicFallback(conversation.primaryChannel, latestInbound),
        modelKey: 'fallback-heuristic',
      };
      // Best-effort log; we don't want a transient AI plane outage to
      // surface as a hard error in the inbox.
      console.warn('suggested-replies: AI plane unavailable', err);
    }

    this.cache.set(cacheKey, { result, expiresAt: Date.now() + CACHE_TTL_MS });
    return result;
  }

  // Sweeps stale entries — called from a cron tick so the cache map
  // doesn't grow without bound on a long-lived pod.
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
  // For now we just emit an audit-able event; the AI plane's reinforcement
  // loop subscribes via Kafka.
  async recordSelection(
    tenantId: string,
    projectId: string,
    conversationId: string,
    input: { suggestionIndex: number; modelKey: string; sentText: string; editDistance: number },
  ): Promise<void> {
    // We piggy-back on the existing audit log rather than minting a new
    // table — these rows are usage-grade telemetry, not contract data.
    await this.prisma.auditEvent
      .create({
        data: {
          tenantId,
          actorId: null,
          actorKind: 'SYSTEM',
          action: 'agent.suggested_reply.selected',
          resourceType: 'Conversation',
          resourceId: conversationId,
          metadataJson: {
            projectId,
            suggestionIndex: input.suggestionIndex,
            modelKey: input.modelKey,
            editDistance: input.editDistance,
            // Don't record the literal text — it's content, governed by
            // the conversation retention policy, not the audit policy.
          } as any,
          rowHash: crypto.createHash('sha256').update(`sel:${conversationId}:${Date.now()}`).digest('hex'),
        },
      })
      .catch(() => {
        // Audit insert depends on the chain helper; if the route is
        // disabled we degrade silently rather than fail the request.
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
  latestInbound: { renderedJson: unknown; payloadJson: unknown; subject: string | null } | undefined,
): ReplySuggestion[] {
  // Generic bedrock suggestions a human can edit. Better than blank UI
  // when the AI plane is down. Channel-aware copy lengths so SMS doesn't
  // get a 600-char draft.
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

function extractText(rendered: unknown, payload: unknown, subject: string | null): string {
  for (const blob of [rendered, payload]) {
    if (blob && typeof blob === 'object') {
      const obj = blob as Record<string, unknown>;
      if (typeof obj.text === 'string') return obj.text;
      if (typeof obj.body === 'string') return obj.body;
      if (typeof obj.html === 'string') return (obj.html as string).replace(/<[^>]+>/g, ' ');
    }
  }
  return subject ?? '';
}
