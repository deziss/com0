// Conversation auto-summarization.
//
// Long support threads (50+ messages, multiple channels, multiple
// hand-offs) are painful to scan. This service produces a 4-bullet
// summary the agent inbox shows at the top of each thread:
//
//   • Customer: who, key context (account tier, last order id, etc).
//   • Issue: a one-sentence framing.
//   • What's been tried: enumerated steps already taken.
//   • Sentiment: 0..100 and a short trend marker (warming / cooling).
//
// AI state (summary text, sentiment, labels) lives in
// `conversations.metadata_json` — there are no dedicated columns. Reads
// extract from the JSONB; writes merge with `||` so unrelated keys are
// preserved.

import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';

export interface ConversationSummary {
  conversationId: string;
  bullets: string[];
  sentimentScore: number | null;
  sentimentTrend: 'WARMING' | 'COOLING' | 'STABLE' | null;
  intentLabels: string[];
  topicLabels: string[];
  generatedAt: string;
  modelKey: string;
  cached: boolean;
}

const STALE_AFTER_MS = 5 * 60 * 1000;

interface ConvRow {
  id: string;
  metadata_json: unknown;
}

interface MsgRow {
  direction: 'INBOUND' | 'OUTBOUND';
  channel: string;
  to_identifier: string | null;
  from_identifier: string | null;
  subject: string | null;
  body_preview: string | null;
  metadata_json: unknown;
  created_at: Date;
}

@Injectable()
export class ConversationSummaryService {
  constructor(private readonly prisma: PrismaService) {}

  async getOrGenerate(
    tenantId: string,
    projectId: string,
    conversationId: string,
    opts: { force?: boolean } = {},
  ): Promise<ConversationSummary> {
    const [conv] = await this.prisma.$queryRawUnsafe<ConvRow[]>(
      `SELECT id, metadata_json FROM conversations
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND project_id = $3::uuid LIMIT 1`,
      conversationId, tenantId, projectId,
    );
    if (!conv) throw new NotFoundException('conversation not found');

    const meta = (conv.metadata_json ?? {}) as Record<string, unknown>;
    const aiSummary = meta.aiSummary as string | undefined;
    const aiSummaryAtRaw = meta.aiSummaryAt as string | undefined;
    const aiSummaryAt = aiSummaryAtRaw ? new Date(aiSummaryAtRaw) : null;
    const sentimentScore = (meta.sentimentScore as number | null | undefined) ?? null;
    const intentLabels = ((meta.intentLabels ?? []) as string[]);
    const topicLabels = ((meta.topicLabels ?? []) as string[]);

    const isStale =
      !aiSummary || !aiSummaryAt || Date.now() - aiSummaryAt.getTime() > STALE_AFTER_MS;

    if (!opts.force && !isStale && aiSummary) {
      return {
        conversationId,
        bullets: parseBullets(aiSummary),
        sentimentScore,
        sentimentTrend: null,
        intentLabels,
        topicLabels,
        generatedAt: aiSummaryAt!.toISOString(),
        modelKey: 'cached',
        cached: true,
      };
    }

    return this.generate(tenantId, projectId, conversationId);
  }

  async generate(
    tenantId: string,
    projectId: string,
    conversationId: string,
  ): Promise<ConversationSummary> {
    const messages = await this.prisma.$queryRawUnsafe<MsgRow[]>(
      `SELECT m.direction, m.channel, m.to_identifier, m.from_identifier,
              m.subject, m.body_preview, m.metadata_json, m.created_at
       FROM conversation_messages cm
       JOIN messages m ON m.id = cm.message_id
       WHERE cm.conversation_id = $1::uuid
       ORDER BY m.created_at ASC
       LIMIT 200`,
      conversationId,
    );

    if (messages.length === 0) {
      return this.persist(conversationId, {
        bullets: ['No messages on this conversation yet.'],
        sentimentScore: null,
        sentimentTrend: 'STABLE',
        intentLabels: [],
        topicLabels: [],
        modelKey: 'noop',
      });
    }

    const transcript = messages
      .map(
        (m) =>
          `[${m.direction === 'INBOUND' ? '<' : '>'}${m.channel}] ${extractText(m.metadata_json, m.body_preview, m.subject)}`,
      )
      .join('\n');

    const llmResponse = await callAiPlane({
      tenantId,
      projectId,
      conversationId,
      transcript,
    }).catch((err) => fallbackSummary(messages, err));

    return this.persist(conversationId, llmResponse);
  }

  private async persist(
    conversationId: string,
    out: {
      bullets: string[];
      sentimentScore: number | null;
      sentimentTrend: 'WARMING' | 'COOLING' | 'STABLE' | null;
      intentLabels: string[];
      topicLabels: string[];
      modelKey: string;
    },
  ): Promise<ConversationSummary> {
    const aiSummary = out.bullets.map((b) => '• ' + b).join('\n');
    const now = new Date();
    await this.prisma.$executeRawUnsafe(
      `UPDATE conversations
       SET metadata_json = COALESCE(metadata_json, '{}'::jsonb) || $2::jsonb,
           updated_at = now()
       WHERE id = $1::uuid`,
      conversationId,
      JSON.stringify({
        aiSummary,
        aiSummaryAt: now.toISOString(),
        sentimentScore: out.sentimentScore,
        intentLabels: out.intentLabels,
        topicLabels: out.topicLabels,
      }),
    );
    return {
      conversationId,
      bullets: out.bullets,
      sentimentScore: out.sentimentScore,
      sentimentTrend: out.sentimentTrend,
      intentLabels: out.intentLabels,
      topicLabels: out.topicLabels,
      generatedAt: now.toISOString(),
      modelKey: out.modelKey,
      cached: false,
    };
  }
}

// ---------- AI plane bridge --------------------------------------------------

interface SummaryResponse {
  bullets: string[];
  sentimentScore: number | null;
  sentimentTrend: 'WARMING' | 'COOLING' | 'STABLE' | null;
  intentLabels: string[];
  topicLabels: string[];
  modelKey: string;
}

async function callAiPlane(input: {
  tenantId: string;
  projectId: string;
  conversationId: string;
  transcript: string;
}): Promise<SummaryResponse> {
  const url = `${process.env.AI_PLANE_URL ?? 'http://ai-agents:8080'}/conversations/summarize`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!res.ok) {
    throw new Error(`AI plane returned ${res.status}: ${await res.text()}`);
  }
  return (await res.json()) as SummaryResponse;
}

function fallbackSummary(messages: MsgRow[], reason: Error): SummaryResponse {
  const inboundCount = messages.filter((m) => m.direction === 'INBOUND').length;
  const outboundCount = messages.filter((m) => m.direction === 'OUTBOUND').length;
  const last = messages[messages.length - 1]!;
  const lastText = extractText(last.metadata_json, last.body_preview, last.subject).slice(0, 140);
  return {
    bullets: [
      `Thread spans ${messages.length} messages (${inboundCount} in, ${outboundCount} out).`,
      `Latest activity: "${lastText}"`,
      `AI summary unavailable: ${reason.message}. Showing fallback heuristic.`,
    ],
    sentimentScore: null,
    sentimentTrend: 'STABLE',
    intentLabels: [],
    topicLabels: [],
    modelKey: 'fallback-heuristic',
  };
}

function extractText(metadata: unknown, bodyPreview: string | null, subject: string | null): string {
  if (metadata && typeof metadata === 'object') {
    const obj = metadata as Record<string, unknown>;
    if (typeof obj.text === 'string') return obj.text;
    if (typeof obj.body === 'string') return obj.body;
    if (typeof obj.html === 'string') return stripHtml(obj.html);
  }
  return bodyPreview ?? subject ?? '';
}

function stripHtml(html: string): string {
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

function parseBullets(summary: string): string[] {
  return summary
    .split(/\n/)
    .map((l) => l.replace(/^[•\-*]\s*/, '').trim())
    .filter(Boolean);
}
