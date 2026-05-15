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
// The summary is regenerated on demand (the dashboard's "Refresh"
// button) and asynchronously after every Nth inbound message. We cache
// in `Conversation.aiSummary` + `aiSummaryAt` so the inbox renders
// instantly; a stale summary is fine for the UI hint.
//
// We delegate to the Python AI plane for the actual LLM call. The
// service here is the orchestrator — it gathers the messages, builds
// the prompt, persists the result.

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

@Injectable()
export class ConversationSummaryService {
  constructor(private readonly prisma: PrismaService) {}

  async getOrGenerate(
    tenantId: string,
    projectId: string,
    conversationId: string,
    opts: { force?: boolean } = {},
  ): Promise<ConversationSummary> {
    const conv = await this.prisma.conversation.findFirst({
      where: { id: conversationId, tenantId, projectId },
      select: {
        id: true,
        aiSummary: true,
        aiSummaryAt: true,
        sentimentScore: true,
        intentLabels: true,
        topicLabels: true,
      },
    });
    if (!conv) throw new NotFoundException('conversation not found');

    const isStale =
      !conv.aiSummary ||
      !conv.aiSummaryAt ||
      Date.now() - conv.aiSummaryAt.getTime() > STALE_AFTER_MS;

    if (!opts.force && !isStale && conv.aiSummary) {
      return {
        conversationId,
        bullets: parseBullets(conv.aiSummary),
        sentimentScore: conv.sentimentScore,
        sentimentTrend: null,
        intentLabels: conv.intentLabels,
        topicLabels: conv.topicLabels,
        generatedAt: conv.aiSummaryAt!.toISOString(),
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
    // Pull last 200 messages — enough for context, bounded enough that
    // we don't blow a token budget on a 5,000-msg thread.
    const messages = await this.prisma.message.findMany({
      where: { conversationId },
      orderBy: { createdAt: 'asc' },
      take: 200,
      select: {
        direction: true,
        channel: true,
        toIdentifier: true,
        fromIdentifier: true,
        subject: true,
        renderedJson: true,
        payloadJson: true,
        createdAt: true,
      },
    });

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
          `[${m.direction === 'INBOUND' ? '<' : '>'}${m.channel}] ${extractText(m.renderedJson, m.payloadJson, m.subject)}`,
      )
      .join('\n');

    const llmResponse = await callAiPlane({
      tenantId,
      projectId,
      conversationId,
      transcript,
    }).catch((err) => {
      // Fallback summary so the UI never shows blank — synthesize a
      // crude heuristic summary from the last few messages. Production
      // alarms on aiPlaneFailures > 0.
      return fallbackSummary(messages, err);
    });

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
    await this.prisma.conversation.update({
      where: { id: conversationId },
      data: {
        aiSummary,
        aiSummaryAt: new Date(),
        sentimentScore: out.sentimentScore,
        intentLabels: out.intentLabels,
        topicLabels: out.topicLabels,
      },
    });
    return {
      conversationId,
      bullets: out.bullets,
      sentimentScore: out.sentimentScore,
      sentimentTrend: out.sentimentTrend,
      intentLabels: out.intentLabels,
      topicLabels: out.topicLabels,
      generatedAt: new Date().toISOString(),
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

function fallbackSummary(
  messages: { direction: string; channel: string; renderedJson: unknown; payloadJson: unknown; subject: string | null }[],
  reason: Error,
): SummaryResponse {
  const inboundCount = messages.filter((m) => m.direction === 'INBOUND').length;
  const outboundCount = messages.filter((m) => m.direction === 'OUTBOUND').length;
  const last = messages[messages.length - 1];
  const lastText = extractText(last.renderedJson, last.payloadJson, last.subject).slice(0, 140);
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

function extractText(rendered: unknown, payload: unknown, subject: string | null): string {
  // Prefer rendered.text (already templated). Fall back to payload.text /
  // payload.body. Email subjects show up in scanline form too.
  for (const blob of [rendered, payload]) {
    if (blob && typeof blob === 'object') {
      const obj = blob as Record<string, unknown>;
      if (typeof obj.text === 'string') return obj.text;
      if (typeof obj.body === 'string') return obj.body;
      if (typeof obj.html === 'string') return stripHtml(obj.html);
    }
  }
  return subject ?? '';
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
