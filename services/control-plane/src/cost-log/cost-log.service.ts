// Per-message cost drill-in.
//
// Operators ask "exactly what did we charge for this one send?". The
// dispatcher already writes `cost_micros_usd` onto the Message row at
// finalisation; this service exposes the breakdown:
//
//   • provider cost  — wholesale rate × units (segments / message /
//                      minute) at send time
//   • Com0 margin    — what we keep on top
//   • tax            — applied per the tenant's residency
//   • subtotal       — provider + margin
//   • total          — subtotal + tax
//
// We compute breakdowns on demand from the rate-card module rather
// than storing every component on the Message row — the row is hot,
// the breakdown is cold (operator pulls it once when they're
// debugging an invoice). Keeps the message table narrow.

import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';
import { CostService } from '../cost/cost.service.js';
import type { RateChannel } from '../cost/rate-cards.js';

export interface MessageCostBreakdown {
  messageId: string;
  channel: string;
  provider: string | null;
  to: string | null;
  unitCount: number;
  unit: 'message' | 'segment' | 'minute';
  providerCostMicros: number;
  marginMicros: number;
  subtotalMicros: number;
  taxMicros: number;
  taxLabel: string;
  totalMicros: number;
  // The reconstructed total may differ from the stored value if rate
  // cards changed since the send. We surface both so operators can
  // explain a one-off discrepancy.
  storedCostMicros: number | null;
  ratecardDriftMicros: number;
  finalisedAt: string | null;
  createdAt: string;
}

interface MsgRow {
  id: string;
  channel: string;
  provider: string | null;
  to_identifier: string | null;
  cost_micros_usd: bigint | null;
  created_at: Date;
  metadata_json: unknown;
}

@Injectable()
export class CostLogService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly costs: CostService,
  ) {}

  async forMessage(
    tenantId: string,
    projectId: string,
    messageId: string,
  ): Promise<MessageCostBreakdown> {
    const [m] = await this.prisma.$queryRawUnsafe<MsgRow[]>(
      `SELECT id, channel, provider, to_identifier, cost_micros_usd, created_at, metadata_json
       FROM messages
       WHERE id = $1 AND tenant_id = $2 AND project_id = $3
       LIMIT 1`,
      messageId,
      tenantId,
      projectId,
    );
    if (!m) throw new NotFoundException('message not found');

    const country = pickCountry(m.to_identifier ?? '');
    const body = extractBody(m.metadata_json);
    const channel = m.channel as RateChannel;

    let estimate;
    try {
      estimate = await this.costs.estimate({
        tenantId,
        channel,
        countryCode: country,
        volume: 1,
        smsBody: channel === 'SMS' ? body : undefined,
      });
    } catch {
      estimate = null;
    }
    const provider = m.provider ? String(m.provider).toLowerCase() : null;
    const matched = estimate?.providers.find((p) => p.provider === provider) ?? estimate?.providers[0];

    const stored = m.cost_micros_usd != null ? Number(m.cost_micros_usd) : null;
    const total = matched?.totalMicros ?? stored ?? 0;
    const drift = stored != null ? total - stored : 0;

    return {
      messageId: m.id,
      channel: m.channel,
      provider,
      to: m.to_identifier,
      unitCount: matched?.unitCount ?? estimate?.unitCountPerMessage ?? 1,
      unit: matched?.unit ?? 'message',
      providerCostMicros: matched?.providerCostMicros ?? 0,
      marginMicros: matched?.marginMicros ?? 0,
      subtotalMicros: matched?.subtotalMicros ?? 0,
      taxMicros: matched?.taxMicros ?? 0,
      taxLabel: matched?.taxLabel ?? '—',
      totalMicros: total,
      storedCostMicros: stored,
      ratecardDriftMicros: drift,
      finalisedAt: m.created_at.toISOString(),
      createdAt: m.created_at.toISOString(),
    };
  }

  // Roll-up: spend per (channel, country) over a window. Backs the
  // dashboard's cost explorer's pivot view.
  async rollupByChannelCountry(
    tenantId: string,
    projectId: string,
    days = 30,
  ): Promise<{ channel: string; country: string; messages: number; totalMicros: number }[]> {
    type Row = { channel: string; country: string; messages: bigint; total: bigint };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT channel,
              COALESCE(SUBSTRING(to_identifier FROM '^\\+(\\d{1,3})'), 'unknown') AS country,
              COUNT(*)::bigint AS messages,
              COALESCE(SUM(cost_micros_usd), 0)::bigint AS total
       FROM messages
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid
         AND direction = 'OUTBOUND'
         AND created_at >= now() - ($3 || ' days')::interval
       GROUP BY channel, country
       ORDER BY total DESC`,
      tenantId,
      projectId,
      days,
    );
    return rows.map((r) => ({
      channel: r.channel,
      country: r.country,
      messages: Number(r.messages),
      totalMicros: Number(r.total),
    }));
  }
}

// ---------- Helpers --------------------------------------------------------

function extractBody(metadata: unknown): string {
  if (metadata && typeof metadata === 'object') {
    const obj = metadata as Record<string, unknown>;
    if (typeof obj.text === 'string') return obj.text;
    if (typeof obj.body === 'string') return obj.body;
  }
  return '';
}

function pickCountry(identifier: string): string {
  if (!identifier.startsWith('+')) return '*';
  // Coarse: longest-prefix match against a small alpha-2 list. The
  // cost service has the canonical mapping; we re-derive a country
  // from the dial code so this drill-in stays cheap.
  const prefixes: Record<string, string> = {
    '+1': 'US',
    '+44': 'GB',
    '+91': 'IN',
    '+49': 'DE',
    '+33': 'FR',
    '+34': 'ES',
    '+39': 'IT',
    '+81': 'JP',
    '+86': 'CN',
    '+61': 'AU',
    '+55': 'BR',
    '+52': 'MX',
  };
  const sorted = Object.keys(prefixes).sort((a, b) => b.length - a.length);
  return prefixes[sorted.find((p) => identifier.startsWith(p)) ?? '+1'] ?? '*';
}
