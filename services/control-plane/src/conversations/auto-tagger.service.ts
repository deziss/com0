// Conversation auto-tagger.
//
// Walks recent inbound messages on a conversation and emits two
// label types:
//
//   • intent — what the customer is trying to accomplish ("refund",
//              "track-order", "cancel-account", "billing-question",
//              "feedback", "abuse")
//   • topic  — the noun the conversation is about ("shipping",
//              "promo-code", "login", "subscription")
//
// We delegate the classification to the AI plane (which holds the
// label taxonomy + the prompt). This service is the orchestrator:
// pull the messages, request the labels, persist on the conversation.
//
// AI-state (labels, summary timestamp) lives in `conversations.metadata_json`
// rather than dedicated columns; reads extract from the JSONB, writes
// merge with `||` so we never clobber unrelated keys.

import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';

export interface AutoTagResult {
  conversationId: string;
  intentLabels: string[];
  topicLabels: string[];
  confidence: number;             // 0..1 — average confidence across labels
  modelKey: string;
  taggedAt: string;
  cached: boolean;
}

const STALE_AFTER_MS = 6 * 60 * 60 * 1000;       // 6 h

interface ConvRow {
  id: string;
  channel: string;
  metadata_json: unknown;
}

interface MsgRow {
  body_preview: string | null;
  metadata_json: unknown;
  subject: string | null;
  created_at: Date;
}

@Injectable()
export class ConversationAutoTaggerService {
  constructor(private readonly prisma: PrismaService) {}

  async tagOne(
    tenantId: string,
    projectId: string,
    conversationId: string,
    opts: { force?: boolean } = {},
  ): Promise<AutoTagResult> {
    const [conv] = await this.prisma.$queryRawUnsafe<ConvRow[]>(
      `SELECT id, primary_channel AS channel, metadata_json FROM conversations
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND project_id = $3::uuid LIMIT 1`,
      conversationId, tenantId, projectId,
    );
    if (!conv) throw new NotFoundException('conversation not found');

    const meta = (conv.metadata_json ?? {}) as Record<string, unknown>;
    const intentLabels = ((meta.intentLabels ?? []) as string[]);
    const topicLabels = ((meta.topicLabels ?? []) as string[]);
    const aiSummaryAtRaw = meta.aiSummaryAt as string | undefined;
    const aiSummaryAt = aiSummaryAtRaw ? new Date(aiSummaryAtRaw) : null;

    if (
      !opts.force &&
      aiSummaryAt &&
      Date.now() - aiSummaryAt.getTime() < STALE_AFTER_MS &&
      (intentLabels.length > 0 || topicLabels.length > 0)
    ) {
      return {
        conversationId,
        intentLabels,
        topicLabels,
        confidence: 1,
        modelKey: 'cached',
        taggedAt: aiSummaryAt.toISOString(),
        cached: true,
      };
    }

    const messages = await this.prisma.$queryRawUnsafe<MsgRow[]>(
      `SELECT m.body_preview, m.metadata_json, m.subject, m.created_at
       FROM conversation_messages cm
       JOIN messages m ON m.id = cm.message_id
       WHERE cm.conversation_id = $1::uuid AND m.direction = 'INBOUND'
       ORDER BY m.created_at DESC
       LIMIT 12`,
      conversationId,
    );
    if (messages.length === 0) {
      return {
        conversationId,
        intentLabels: [],
        topicLabels: [],
        confidence: 0,
        modelKey: 'no-inbound',
        taggedAt: new Date().toISOString(),
        cached: false,
      };
    }

    const transcript = messages
      .reverse()
      .map((m) => extractText(m.metadata_json, m.body_preview, m.subject))
      .filter((t) => t.trim().length > 0)
      .join('\n');

    const labels = await this.classify({
      tenantId,
      projectId,
      conversationId,
      channel: conv.channel,
      transcript,
    });

    const now = new Date();
    await this.prisma.$executeRawUnsafe(
      `UPDATE conversations
       SET metadata_json = COALESCE(metadata_json, '{}'::jsonb) || $2::jsonb,
           updated_at = now()
       WHERE id = $1::uuid`,
      conversationId,
      JSON.stringify({
        intentLabels: labels.intentLabels,
        topicLabels: labels.topicLabels,
        aiSummaryAt: now.toISOString(),
      }),
    );

    return {
      conversationId,
      ...labels,
      taggedAt: now.toISOString(),
      cached: false,
    };
  }

  // ---------- Backfill (batch) ------------------------------------------
  //
  // Picks the N most-recently-active conversations that don't have any
  // intent labels yet and tags them. Labels are stored inside
  // `metadata_json->'intentLabels'`, so the unlabeled predicate is a
  // JSONB-path check rather than an array column read.

  async backfill(tenantId: string, projectId: string, limit = 50): Promise<{ tagged: number }> {
    type Row = { id: string };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT c.id FROM conversations c
       WHERE c.tenant_id = $1::uuid AND c.project_id = $2::uuid
         AND (c.metadata_json->'intentLabels' IS NULL
              OR jsonb_array_length(COALESCE(c.metadata_json->'intentLabels','[]'::jsonb)) = 0)
       ORDER BY c.updated_at DESC
       LIMIT $3`,
      tenantId,
      projectId,
      Math.min(Math.max(limit, 1), 500),
    );
    let tagged = 0;
    for (const r of rows) {
      try {
        await this.tagOne(tenantId, projectId, r.id, { force: true });
        tagged++;
      } catch {
        // Skip — backfill is best-effort.
      }
    }
    return { tagged };
  }

  // ---------- AI plane bridge -------------------------------------------

  private async classify(input: {
    tenantId: string;
    projectId: string;
    conversationId: string;
    channel: string;
    transcript: string;
  }): Promise<{
    intentLabels: string[];
    topicLabels: string[];
    confidence: number;
    modelKey: string;
  }> {
    try {
      const url = `${process.env.AI_PLANE_URL ?? 'http://ai-agents:8080'}/conversations/auto-tag`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      });
      if (!res.ok) throw new Error(`AI plane returned ${res.status}`);
      return (await res.json()) as {
        intentLabels: string[];
        topicLabels: string[];
        confidence: number;
        modelKey: string;
      };
    } catch {
      return heuristicTags(input.transcript);
    }
  }
}

// ---------- Helpers --------------------------------------------------------

function extractText(metadata: unknown, bodyPreview: string | null, subject: string | null): string {
  if (metadata && typeof metadata === 'object') {
    const obj = metadata as Record<string, unknown>;
    if (typeof obj.text === 'string') return obj.text;
    if (typeof obj.body === 'string') return obj.body;
    if (typeof obj.html === 'string') return (obj.html as string).replace(/<[^>]+>/g, ' ');
  }
  return bodyPreview ?? subject ?? '';
}

function heuristicTags(transcript: string): {
  intentLabels: string[];
  topicLabels: string[];
  confidence: number;
  modelKey: string;
} {
  const lower = transcript.toLowerCase();
  const intents: string[] = [];
  const topics: string[] = [];
  if (/\brefund|chargeback|money back\b/.test(lower)) {
    intents.push('refund');
    topics.push('billing');
  }
  if (/\btrack|tracking|where is my\b/.test(lower)) {
    intents.push('track-order');
    topics.push('shipping');
  }
  if (/\bcancel|unsubscribe|stop my\b/.test(lower)) {
    intents.push('cancel');
    topics.push('subscription');
  }
  if (/\bpassword|sign in|log in|cant log/.test(lower)) {
    intents.push('account-access');
    topics.push('login');
  }
  if (/\b(thank|thanks|appreciate)\b/.test(lower) && intents.length === 0) {
    intents.push('feedback-positive');
  }
  return {
    intentLabels: dedupe(intents),
    topicLabels: dedupe(topics),
    confidence: intents.length > 0 ? 0.4 : 0.1,
    modelKey: 'fallback-heuristic',
  };
}

function dedupe<T>(xs: T[]): T[] {
  return Array.from(new Set(xs));
}
