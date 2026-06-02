// Send-time optimization.
//
// Question: when is each contact most likely to engage with a message?
// We answer it with a small per-contact, per-channel histogram over
// hour-of-day (in the contact's own time zone), built from the last
// N=200 message events. The dispatcher can then ask "best time to send
// to this contact in the next 24h?" and either schedule for that hour
// or send now if we're already inside it.
//
// We deliberately do not use an LLM for this. The signal is small +
// well-understood, and a deterministic histogram is auditable in a way
// an LLM-driven recommendation isn't. Future iterations can layer ML
// (recency-weighted, day-of-week + funnel-stage features) on top.
//
// Storage: we cache the histogram + last-computed-at on the Contact
// row's metadata blob so a hot path read is a single Postgres lookup.
// The recompute job runs hourly per project — overkill for low-volume
// senders, fine for high-volume — and refreshes the cache.

import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';

const RECOMPUTE_AFTER_MS = 60 * 60 * 1000;       // 1 hour

export interface BestTime {
  contactId: string;
  channel: 'EMAIL' | 'SMS' | 'WHATSAPP' | 'PUSH';
  // Hour of day (0..23) in the contact's local timezone.
  bestHour: number;
  // Engagement rate for that hour, 0..1.
  bestEngagement: number;
  // Histogram[0..23], rates summing to ~1.
  histogram: number[];
  // ISO time we recommend sending; if null, send now.
  recommendedAt: string | null;
  // True if we have <30 events; the recommendation is a global default.
  cold: boolean;
  computedAt: string;
  contactTimezone: string | null;
}

@Injectable()
export class SendTimeService {
  constructor(private readonly prisma: PrismaService) {}

  async recommend(input: {
    tenantId: string;
    projectId: string;
    contactId: string;
    channel: BestTime['channel'];
  }): Promise<BestTime> {
    const query = `SELECT id, timezone, attributes_json as attributes FROM contacts
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND project_id = $3::uuid LIMIT 1`;
    const [contact] = await this.prisma.$queryRawUnsafe<{ id: string; timezone: string | null; attributes: unknown }[]>(
      query,
      input.contactId, input.tenantId, input.projectId,
    );
    if (!contact) throw new NotFoundException('contact not found');

    const cached = readCached(contact.attributes, input.channel);
    if (cached && Date.now() - new Date(cached.computedAt).getTime() < RECOMPUTE_AFTER_MS) {
      return this.materialize(cached, contact.timezone, input.contactId, input.channel);
    }

    const fresh = await this.compute(
      input.tenantId,
      input.projectId,
      input.contactId,
      input.channel,
      contact.timezone,
    );
    await this.cache(contact, input.channel, fresh);
    return this.materialize(fresh, contact.timezone, input.contactId, input.channel);
  }

  // ---------- Compute ----------------------------------------------------

  private async compute(
    tenantId: string,
    projectId: string,
    contactId: string,
    channel: BestTime['channel'],
    timezone: string | null,
  ): Promise<CachedHistogram> {
    // Fetch the last 200 OPEN/CLICK/READ events for this contact +
    // channel, projected to hour-of-day in the contact's timezone.
    type Row = { occurred_at: Date; kind: string };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT me.occurred_at, me.kind
       FROM message_events me
       JOIN messages m ON m.id = me.message_id
       WHERE m.tenant_id = $1::uuid
         AND m.project_id = $2::uuid
         AND m.contact_id = $3::uuid
         AND m.channel = $4
         AND me.kind IN ('READ','CLICKED','DELIVERY_RECEIPT')
       ORDER BY me.occurred_at DESC
       LIMIT 200`,
      tenantId,
      projectId,
      contactId,
      channel,
    );

    const histogram = new Array<number>(24).fill(0);
    const tz = timezone ?? 'UTC';
    for (const r of rows) {
      const hour = hourInTimezone(r.occurred_at, tz);
      // Weight CLICK > READ > DELIVERY so the "best hour" tracks real
      // engagement, not just delivery acceptance.
      const weight = r.kind === 'CLICKED' ? 3 : r.kind === 'READ' ? 2 : 1;
      histogram[hour] += weight;
    }
    const total = histogram.reduce((a, b) => a + b, 0);
    const cold = rows.length < 30;
    let bestHour = 9; // global default if cold
    let bestEngagement = 0;
    if (total > 0) {
      let max = 0;
      for (let h = 0; h < 24; h++) {
        if (histogram[h] > max) {
          max = histogram[h];
          bestHour = h;
        }
      }
      bestEngagement = max / total;
    }
    const normalized = total > 0 ? histogram.map((h) => h / total) : histogram;
    return {
      bestHour,
      bestEngagement,
      histogram: normalized,
      cold,
      computedAt: new Date().toISOString(),
    };
  }

  private materialize(
    cached: CachedHistogram,
    timezone: string | null,
    contactId: string,
    channel: BestTime['channel'],
  ): BestTime {
    const now = new Date();
    const tz = timezone ?? 'UTC';
    const currentHour = hourInTimezone(now, tz);
    let recommendedAt: string | null = null;
    if (currentHour !== cached.bestHour) {
      // Schedule for the next occurrence of bestHour in the contact's tz.
      recommendedAt = nextOccurrence(now, tz, cached.bestHour).toISOString();
    }
    return {
      contactId,
      channel,
      bestHour: cached.bestHour,
      bestEngagement: cached.bestEngagement,
      histogram: cached.histogram,
      recommendedAt,
      cold: cached.cold,
      computedAt: cached.computedAt,
      contactTimezone: timezone,
    };
  }

  private async cache(
    contact: { id: string; attributes: unknown },
    channel: BestTime['channel'],
    cached: CachedHistogram,
  ): Promise<void> {
    const attrs = (contact.attributes ?? {}) as Record<string, unknown>;
    const sendTime = (attrs['_com0_sendTime'] ?? {}) as Record<string, CachedHistogram>;
    sendTime[channel] = cached;
    const query = `UPDATE contacts SET attributes_json = $2::jsonb, updated_at = now() WHERE id = $1::uuid`;
    await this.prisma.$executeRawUnsafe(
      query,
      contact.id,
      JSON.stringify({ ...attrs, _com0_sendTime: sendTime }),
    );
  }
}

// ---------- Helpers --------------------------------------------------------

interface CachedHistogram {
  bestHour: number;
  bestEngagement: number;
  histogram: number[];
  cold: boolean;
  computedAt: string;
}

function readCached(attrs: unknown, channel: string): CachedHistogram | null {
  if (!attrs || typeof attrs !== 'object') return null;
  const obj = attrs as Record<string, unknown>;
  const sendTime = (obj['_com0_sendTime'] ?? {}) as Record<string, CachedHistogram>;
  return sendTime[channel] ?? null;
}

function hourInTimezone(date: Date, tz: string): number {
  // Cheap formatter — Intl is on every Node release we target.
  try {
    const fmt = new Intl.DateTimeFormat('en-US', {
      hour: 'numeric',
      hour12: false,
      timeZone: tz,
    });
    const value = fmt.formatToParts(date).find((p) => p.type === 'hour')?.value ?? '0';
    const n = Number(value);
    // Some locales return "24" for midnight; normalize.
    return n === 24 ? 0 : n;
  } catch {
    return date.getUTCHours();
  }
}

// Find the next moment when the wall-clock hour in `tz` equals `targetHour`.
// We do a rough check forward in 1-hour increments — bounded at 24 — which
// is good enough for the recommendation horizon.
function nextOccurrence(now: Date, tz: string, targetHour: number): Date {
  for (let offsetMinutes = 1; offsetMinutes <= 60 * 24; offsetMinutes++) {
    const candidate = new Date(now.getTime() + offsetMinutes * 60_000);
    if (hourInTimezone(candidate, tz) === targetHour) {
      // Snap to the top of the hour for nicer scheduling boundaries.
      candidate.setUTCMinutes(0, 0, 0);
      return candidate;
    }
  }
  return now;
}
