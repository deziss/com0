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
// Two trigger surfaces:
//
//   • on-demand (operator pressed "Re-tag" in the inbox)
//   • event-driven (Kafka consumer fires this every Nth inbound)
//
// A simple "stop word" + reuse heuristic prevents us from re-tagging
// quiet conversations we already labelled within the last 6 hours.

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

@Injectable()
export class ConversationAutoTaggerService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Single conversation ----------------------------------------

  async tagOne(
    tenantId: string,
    projectId: string,
    conversationId: string,
    opts: { force?: boolean } = {},
  ): Promise<AutoTagResult> {
    const conv = await this.prisma.conversation.findFirst({
      where: { id: conversationId, tenantId, projectId },
      select: {
        id: true,
        intentLabels: true,
        topicLabels: true,
        aiSummaryAt: true,
        primaryChannel: true,
      },
    });
    if (!conv) throw new NotFoundException('conversation not found');

    // Cache hit when we tagged within the staleness window.
    if (
      !opts.force &&
      conv.aiSummaryAt &&
      Date.now() - conv.aiSummaryAt.getTime() < STALE_AFTER_MS &&
      (conv.intentLabels.length > 0 || conv.topicLabels.length > 0)
    ) {
      return {
        conversationId,
        intentLabels: conv.intentLabels,
        topicLabels: conv.topicLabels,
        confidence: 1,
        modelKey: 'cached',
        taggedAt: conv.aiSummaryAt.toISOString(),
        cached: true,
      };
    }

    const messages = await this.prisma.message.findMany({
      where: { conversationId, direction: 'INBOUND' },
      orderBy: { createdAt: 'desc' },
      take: 12,
      select: {
        renderedJson: true,
        payloadJson: true,
        subject: true,
        createdAt: true,
      },
    });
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
      .map((m) => extractText(m.renderedJson, m.payloadJson, m.subject))
      .filter((t) => t.trim().length > 0)
      .join('\n');

    const labels = await this.classify({
      tenantId,
      projectId,
      conversationId,
      channel: conv.primaryChannel,
      transcript,
    });

    await this.prisma.conversation.update({
      where: { id: conversationId },
      data: {
        intentLabels: labels.intentLabels,
        topicLabels: labels.topicLabels,
        // Reuse aiSummaryAt as the "last AI processing" timestamp so the
        // dashboard renders a single freshness indicator.
        aiSummaryAt: new Date(),
      },
    });

    return {
      conversationId,
      ...labels,
      taggedAt: new Date().toISOString(),
      cached: false,
    };
  }

  // ---------- Backfill (batch) ------------------------------------------
  //
  // Runs from a cron worker. Picks the N most-recently-active
  // conversations that don't have labels yet and tags them. Bounded so
  // a fresh tenant doesn't burn the LLM budget on five-year-old threads.

  async backfill(tenantId: string, projectId: string, limit = 50): Promise<{ tagged: number }> {
    type Row = { id: string };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT c.id FROM conversations c
       WHERE c."tenantId" = $1::uuid AND c."projectId" = $2::uuid
         AND cardinality(c."intentLabels") = 0
       ORDER BY c."updatedAt" DESC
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

// Tiny offline fallback so the dashboard renders even if the AI plane
// is unreachable. Far less accurate than the real classifier — we just
// keyword-spot a handful of common intents.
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
