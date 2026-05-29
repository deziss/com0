// Pricing simulator / quote builder.
//
// Sales reps and the marketing site's cost calculator both need a
// deterministic way to price a send profile. We support two flows:
//
//   • simulate(input) — stateless: returns line-by-line pricing for an
//     ad-hoc profile. The marketing site calls this; nothing persisted.
//   • savedQuote (CRUD) — sales reps build a multi-line quote, share
//     it with the prospect, iterate, eventually accept. Persisted.
//
// Both flows reuse `priceLine()` for consistency — same unit prices,
// same FX, same discount math. Line unit_price is *snapshotted* at
// quote build/save time so the saved quote stays stable if a rate
// card later changes.

import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type QuoteChannel = 'SMS' | 'EMAIL' | 'WHATSAPP' | 'VOICE' | 'PUSH' | 'ADDON';
export type QuoteFor = 'PROSPECT' | 'TENANT';
export type QuoteStatus = 'DRAFT' | 'SENT' | 'ACCEPTED' | 'EXPIRED';

export interface QuoteLineInput {
  channel: QuoteChannel;
  descriptor: string;             // 'US', 'IN', 'utility', 'transactional', 'dedicated_ip'
  quantity: number;
  unitPriceCents?: number;        // ad-hoc override; otherwise resolved from rate card
}

export interface QuoteLine {
  id: string;
  channel: QuoteChannel;
  descriptor: string;
  quantity: number;
  unitPriceCents: number;
  subtotalCents: number;
  rateCardId: string | null;
  sortOrder: number;
}

export interface SimulationResult {
  currency: string;
  fxRate: number;
  lines: QuoteLine[];
  monthlySubtotalCents: number;
  planFeeCents: number;
  discountBps: number;
  discountCents: number;
  monthlyTotalCents: number;
  annualTotalCents: number;
}

export interface SavedQuote {
  id: string;
  tenantId: string | null;
  quoteFor: QuoteFor;
  name: string;
  planId: string | null;
  currency: string;
  fxRate: number;
  discountBps: number;
  monthlyTotalCents: number;
  annualTotalCents: number;
  status: QuoteStatus;
  expiresAt: string | null;
  notes: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  lines: QuoteLine[];
}

@Injectable()
export class PricingSimulatorService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Stateless simulate -----------------------------------------

  async simulate(input: {
    lines: QuoteLineInput[];
    planId?: string;
    currency?: string;
    discountBps?: number;
  }): Promise<SimulationResult> {
    const currency = (input.currency ?? 'USD').toUpperCase();
    const discountBps = input.discountBps ?? 0;
    if (discountBps < 0 || discountBps > 5000) {
      throw new BadRequestException('discountBps must be 0..5000 (0..50%)');
    }
    const fxRate = await this.fxRateFor(currency);

    const planFeeCents = await this.planMonthlyFeeCents(input.planId);
    const resolved: QuoteLine[] = [];
    for (const [i, l] of input.lines.entries()) {
      if (l.quantity < 0 || !Number.isFinite(l.quantity)) {
        throw new BadRequestException(`line ${i}: quantity must be >= 0`);
      }
      const priced = await this.priceLine(l, fxRate);
      resolved.push({
        id: crypto.randomUUID(),
        channel: l.channel,
        descriptor: l.descriptor,
        quantity: l.quantity,
        unitPriceCents: priced.unitPriceCents,
        subtotalCents: Math.round(priced.unitPriceCents * l.quantity),
        rateCardId: priced.rateCardId,
        sortOrder: i,
      });
    }
    const monthlySubtotalCents = resolved.reduce((s, l) => s + l.subtotalCents, 0);
    const discountCents = Math.round((monthlySubtotalCents * discountBps) / 10_000);
    const monthlyTotalCents = planFeeCents + monthlySubtotalCents - discountCents;
    // Annual = monthly × 12, with a small built-in 10% prepay discount we
    // surface in the dashboard; that's the standard "save 2 months" offer.
    const annualTotalCents = Math.round(monthlyTotalCents * 12 * 0.9);
    return {
      currency,
      fxRate,
      lines: resolved,
      monthlySubtotalCents,
      planFeeCents,
      discountBps,
      discountCents,
      monthlyTotalCents,
      annualTotalCents,
    };
  }

  // ---------- Saved quotes -----------------------------------------------

  async saveQuote(input: {
    tenantId: string | null;
    quoteFor: QuoteFor;
    name: string;
    planId?: string;
    currency?: string;
    discountBps?: number;
    lines: QuoteLineInput[];
    expiresAt?: string;
    notes?: string;
    createdBy: string;
  }): Promise<SavedQuote> {
    const simulation = await this.simulate({
      lines: input.lines,
      planId: input.planId,
      currency: input.currency,
      discountBps: input.discountBps,
    });
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO pricing_quotes
         (id, tenant_id, quote_for, name, plan_id, currency, fx_rate,
          discount_bps, monthly_total_cents, annual_total_cents,
          expires_at, notes, created_by)
       VALUES ($1::uuid, $2::uuid, $3, $4, $5::uuid, $6, $7,
               $8, $9, $10, $11, $12, $13::uuid)`,
      id,
      input.tenantId,
      input.quoteFor,
      input.name,
      input.planId ?? null,
      simulation.currency,
      simulation.fxRate,
      simulation.discountBps,
      simulation.monthlyTotalCents,
      simulation.annualTotalCents,
      input.expiresAt ? new Date(input.expiresAt) : null,
      input.notes ?? null,
      input.createdBy,
    );
    for (const l of simulation.lines) {
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO pricing_quote_lines
           (quote_id, channel, descriptor, quantity, unit_price_cents,
            rate_card_id, sort_order)
         VALUES ($1::uuid, $2, $3, $4, $5, $6::uuid, $7)`,
        id,
        l.channel,
        l.descriptor,
        l.quantity,
        l.unitPriceCents,
        l.rateCardId,
        l.sortOrder,
      );
    }
    return this.getQuote(id) as Promise<SavedQuote>;
  }

  async listQuotes(input: { tenantId?: string }): Promise<SavedQuote[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawQuote[]>(
      input.tenantId
        ? `SELECT * FROM pricing_quotes WHERE tenant_id = $1::uuid ORDER BY created_at DESC LIMIT 100`
        : `SELECT * FROM pricing_quotes ORDER BY created_at DESC LIMIT 100`,
      ...(input.tenantId ? [input.tenantId] : []),
    );
    const results: SavedQuote[] = [];
    for (const r of rows) {
      const lines = await this.linesFor(r.id);
      results.push(toQuote(r, lines));
    }
    return results;
  }

  async getQuote(id: string): Promise<SavedQuote | null> {
    const [row] = await this.prisma.$queryRawUnsafe<RawQuote[]>(
      `SELECT * FROM pricing_quotes WHERE id = $1::uuid`,
      id,
    );
    if (!row) return null;
    const lines = await this.linesFor(id);
    return toQuote(row, lines);
  }

  async setStatus(input: {
    quoteId: string;
    status: QuoteStatus;
  }): Promise<void> {
    const result = await this.prisma.$executeRawUnsafe(
      `UPDATE pricing_quotes SET status = $2, updated_at = now() WHERE id = $1::uuid`,
      input.quoteId,
      input.status,
    );
    if (result === 0) throw new NotFoundException('quote not found');
  }

  // Nightly sweep: mark DRAFT/SENT quotes past expires_at as EXPIRED.
  async sweepExpired(): Promise<{ expired: number }> {
    const expired = await this.prisma.$executeRawUnsafe(
      `UPDATE pricing_quotes
       SET status = 'EXPIRED', updated_at = now()
       WHERE status IN ('DRAFT','SENT')
         AND expires_at IS NOT NULL AND expires_at < now()`,
    );
    return { expired };
  }

  // ---------- Internals --------------------------------------------------

  private async priceLine(
    input: QuoteLineInput,
    fxRate: number,
  ): Promise<{ unitPriceCents: number; rateCardId: string | null }> {
    if (input.unitPriceCents !== undefined) {
      return { unitPriceCents: input.unitPriceCents * fxRate, rateCardId: null };
    }
    // Resolve against sms-rate-cards / similar rate-card tables. We
    // query opportunistically — a missing rate row defaults to 0 with
    // a thrown error so the caller can decide whether to bail or override.
    if (input.channel === 'SMS') {
      type Row = { id: string; unit_price_cents: number };
      const [row] = await this.prisma
        .$queryRawUnsafe<Row[]>(
          `SELECT id, unit_price_cents FROM sms_rate_cards
           WHERE country_code = $1 ORDER BY effective_at DESC LIMIT 1`,
          input.descriptor,
        )
        .catch(() => [] as Row[]);
      if (row) return { unitPriceCents: row.unit_price_cents * fxRate, rateCardId: row.id };
    }
    // Built-in fallbacks: shipped in code so the simulator works on a
    // brand-new install without seeding the rate-card tables.
    const fallback = FALLBACK_PRICES[`${input.channel}:${input.descriptor}`]
      ?? FALLBACK_PRICES[`${input.channel}:*`];
    if (fallback === undefined) {
      throw new BadRequestException(
        `no rate for ${input.channel} / "${input.descriptor}" — pass unitPriceCents or add a rate card`,
      );
    }
    return { unitPriceCents: fallback * fxRate, rateCardId: null };
  }

  private async planMonthlyFeeCents(planId?: string): Promise<number> {
    if (!planId) return 0;
    type Row = { monthly_fee_cents: number | null };
    const [row] = await this.prisma
      .$queryRawUnsafe<Row[]>(
        `SELECT monthly_fee_cents FROM plans WHERE id = $1::uuid`,
        planId,
      )
      .catch(() => [] as Row[]);
    return row?.monthly_fee_cents ?? 0;
  }

  private async fxRateFor(currency: string): Promise<number> {
    if (currency === 'USD') return 1;
    // We expect an fx_rates table maintained by the cost module; treat
    // its absence as "rate = 1" for dev environments rather than fail.
    type Row = { rate: number };
    const [row] = await this.prisma
      .$queryRawUnsafe<Row[]>(
        `SELECT rate FROM fx_rates WHERE quote_currency = $1 ORDER BY recorded_at DESC LIMIT 1`,
        currency,
      )
      .catch(() => [] as Row[]);
    return row?.rate ?? 1;
  }

  private async linesFor(quoteId: string): Promise<QuoteLine[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawLine[]>(
      `SELECT * FROM pricing_quote_lines WHERE quote_id = $1::uuid ORDER BY sort_order ASC`,
      quoteId,
    );
    return rows.map(toLine);
  }
}

// Fallback prices (USD cents) used when no rate-card row is found. Kept
// intentionally conservative — the marketing-site simulator wants a real
// number even before sales has wired up the rate cards.
const FALLBACK_PRICES: Record<string, number> = {
  'SMS:*': 0.75,                    // $0.0075 / msg average
  'SMS:US': 0.50,
  'SMS:UK': 0.40,
  'SMS:IN': 0.30,
  'EMAIL:*': 0.01,
  'WHATSAPP:utility': 0.50,
  'WHATSAPP:marketing': 2.50,
  'WHATSAPP:authentication': 0.40,
  'VOICE:*': 1.30,                  // per minute, US average
  'PUSH:*': 0.001,
  'ADDON:dedicated_ip': 80_00,      // $80 / mo
  'ADDON:premium_support': 500_00,  // $500 / mo
};

// ---------- Row mapping ----------------------------------------------------

interface RawQuote {
  id: string;
  tenant_id: string | null;
  quote_for: QuoteFor;
  name: string;
  plan_id: string | null;
  currency: string;
  fx_rate: number;
  discount_bps: number;
  monthly_total_cents: bigint | number;
  annual_total_cents: bigint | number;
  status: QuoteStatus;
  expires_at: Date | null;
  notes: string | null;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
}
interface RawLine {
  id: string;
  quote_id: string;
  channel: QuoteChannel;
  descriptor: string;
  quantity: bigint | number;
  unit_price_cents: number;
  rate_card_id: string | null;
  sort_order: number;
}

function toQuote(r: RawQuote, lines: QuoteLine[]): SavedQuote {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    quoteFor: r.quote_for,
    name: r.name,
    planId: r.plan_id,
    currency: r.currency,
    fxRate: r.fx_rate,
    discountBps: r.discount_bps,
    monthlyTotalCents: Number(r.monthly_total_cents),
    annualTotalCents: Number(r.annual_total_cents),
    status: r.status,
    expiresAt: r.expires_at?.toISOString() ?? null,
    notes: r.notes,
    createdBy: r.created_by,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
    lines,
  };
}
function toLine(r: RawLine): QuoteLine {
  const quantity = Number(r.quantity);
  return {
    id: r.id,
    channel: r.channel,
    descriptor: r.descriptor,
    quantity,
    unitPriceCents: r.unit_price_cents,
    subtotalCents: Math.round(r.unit_price_cents * quantity),
    rateCardId: r.rate_card_id,
    sortOrder: r.sort_order,
  };
}
