// Carrier outage notice board — operator-curated status of upstream
// providers + downstream carriers.
//
// We expose this in two surfaces:
//
//   • Public status page — `listActivePublic()` returns the currently-active
//     entries with `public_visible=TRUE`. Customers see "AT&T US degraded
//     for SMS, T-Mobile US operational." Beats "Twilio is fine, idk why
//     your traffic is failing."
//
//   • Internal admin dashboard — `list()` returns everything including
//     internal-only autodetected anomalies; on-call promotes them to
//     public when they confirm with carrier.
//
// Dispatcher integration (not in this service — lives in the SMS/voice
// dispatcher): on every send, the dispatcher checks
// `getActiveForRoute(provider, carrier, country, channel)` to know whether
// to de-prioritize. We expose that read-side helper here.

import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';
import { ProviderFailoverService } from '../provider-failover/provider-failover.service.js';

export type OutageKind = 'PROVIDER' | 'CARRIER';
export type OutageStatus = 'INVESTIGATING' | 'IDENTIFIED' | 'MONITORING' | 'RESOLVED';
export type Severity = 'OPERATIONAL' | 'DEGRADED' | 'PARTIAL_OUTAGE' | 'MAJOR_OUTAGE';
export type UpdateKind = 'INVESTIGATING' | 'IDENTIFIED' | 'MONITORING' | 'RESOLVED' | 'COMMENT';

export interface Outage {
  id: string;
  kind: OutageKind;
  target: string;
  displayLabel: string;
  status: OutageStatus;
  severity: Severity;
  affectedChannels: string[];
  affectedCountries: string[];
  summary: string;
  source: string;
  externalRef: string | null;
  startedAt: string;
  resolvedAt: string | null;
  publicVisible: boolean;
  createdBy: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface OutageUpdate {
  id: string;
  outageId: string;
  updateKind: UpdateKind;
  body: string;
  postedBy: string | null;
  createdAt: string;
}

// Severities at which we automatically trip provider circuits across all
// projects. DEGRADED is informational (status page) but should NOT trip
// breakers — operators still want traffic going through to gather data.
const TRIP_SEVERITIES = new Set(['PARTIAL_OUTAGE', 'MAJOR_OUTAGE']);

@Injectable()
export class CarrierOutagesService {
  private readonly log = new Logger(CarrierOutagesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly failover: ProviderFailoverService,
  ) {}

  // ---------- Reads -------------------------------------------------------

  // Public status page: only what we've explicitly made customer-visible.
  async listActivePublic(): Promise<Outage[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawOutage[]>(
      `SELECT * FROM carrier_outages
        WHERE public_visible = TRUE AND status <> 'RESOLVED'
        ORDER BY started_at DESC`,
    );
    return rows.map(toOutage);
  }

  async listPublicHistory(days = 30): Promise<Outage[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawOutage[]>(
      `SELECT * FROM carrier_outages
        WHERE public_visible = TRUE
          AND (status = 'RESOLVED' AND resolved_at > now() - ($1 || ' days')::interval)
        ORDER BY resolved_at DESC LIMIT 200`,
      String(Math.max(1, Math.min(365, days))),
    );
    return rows.map(toOutage);
  }

  // Admin view: everything.
  async list(filter: {
    kind?: OutageKind;
    status?: OutageStatus;
    target?: string;
    includeResolved?: boolean;
  } = {}): Promise<Outage[]> {
    const params: unknown[] = [];
    const clauses: string[] = [];
    if (filter.kind) {
      params.push(filter.kind);
      clauses.push(`kind = $${params.length}`);
    }
    if (filter.status) {
      params.push(filter.status);
      clauses.push(`status = $${params.length}`);
    }
    if (filter.target) {
      params.push(filter.target);
      clauses.push(`target = $${params.length}`);
    }
    if (!filter.includeResolved) {
      clauses.push(`status <> 'RESOLVED'`);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = await this.prisma.$queryRawUnsafe<RawOutage[]>(
      `SELECT * FROM carrier_outages ${where}
        ORDER BY started_at DESC LIMIT 500`,
      ...params,
    );
    return rows.map(toOutage);
  }

  async get(id: string): Promise<Outage> {
    const rows = await this.prisma.$queryRawUnsafe<RawOutage[]>(
      `SELECT * FROM carrier_outages WHERE id = $1::uuid`, id,
    );
    if (!rows.length) throw new NotFoundException(`outage ${id} not found`);
    return toOutage(rows[0]);
  }

  async listUpdates(outageId: string): Promise<OutageUpdate[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawUpdate[]>(
      `SELECT * FROM carrier_outage_updates
        WHERE outage_id = $1::uuid
        ORDER BY created_at ASC`,
      outageId,
    );
    return rows.map(toUpdate);
  }

  // Dispatcher hot-path: "is this route degraded?" — returns the most-
  // severe active outage matching (kind, target, channel, country). Used
  // to de-prioritize a degraded provider when alternatives exist.
  async getActiveForRoute(input: {
    provider?: string;
    carrier?: string;
    channel: string;
    country?: string;
  }): Promise<Outage | null> {
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (input.provider) {
      params.push('PROVIDER', input.provider);
      conditions.push(`(kind = $${params.length - 1} AND target = $${params.length})`);
    }
    if (input.carrier) {
      params.push('CARRIER', input.carrier);
      conditions.push(`(kind = $${params.length - 1} AND target = $${params.length})`);
    }
    if (!conditions.length) return null;
    params.push(input.channel);
    const channelParam = `$${params.length}`;
    let countryClause = '';
    if (input.country) {
      params.push(input.country);
      countryClause = `AND (affected_countries = '{}' OR $${params.length} = ANY(affected_countries))`;
    }
    const rows = await this.prisma.$queryRawUnsafe<RawOutage[]>(
      `SELECT * FROM carrier_outages
        WHERE status <> 'RESOLVED'
          AND (${conditions.join(' OR ')})
          AND (affected_channels = '{}' OR ${channelParam} = ANY(affected_channels))
          ${countryClause}
        ORDER BY
          CASE severity
            WHEN 'MAJOR_OUTAGE' THEN 1
            WHEN 'PARTIAL_OUTAGE' THEN 2
            WHEN 'DEGRADED' THEN 3
            ELSE 4
          END,
          started_at DESC
        LIMIT 1`,
      ...params,
    );
    return rows.length ? toOutage(rows[0]) : null;
  }

  // ---------- Writes ------------------------------------------------------

  async create(input: {
    kind: OutageKind;
    target: string;
    displayLabel: string;
    status?: OutageStatus;
    severity?: Severity;
    affectedChannels?: string[];
    affectedCountries?: string[];
    summary: string;
    source?: string;
    externalRef?: string;
    publicVisible?: boolean;
    createdBy?: string;
    metadata?: Record<string, unknown>;
  }): Promise<Outage> {
    if (!input.summary || input.summary.length < 5) {
      throw new BadRequestException('summary is required (≥5 chars)');
    }
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO carrier_outages
        (id, kind, target, display_label, status, severity,
         affected_channels, affected_countries, summary, source,
         external_ref, public_visible, created_by, metadata_json)
       VALUES ($1::uuid,$2,$3,$4,$5,$6,$7::text[],$8::text[],$9,$10,$11,$12,$13,$14::jsonb)`,
      id, input.kind, input.target, input.displayLabel,
      input.status ?? 'INVESTIGATING',
      input.severity ?? 'DEGRADED',
      input.affectedChannels ?? [],
      input.affectedCountries ?? [],
      input.summary,
      input.source ?? 'manual',
      input.externalRef ?? null,
      input.publicVisible ?? true,
      input.createdBy ?? null,
      JSON.stringify(input.metadata ?? {}),
    );
    await this.postUpdate(id, {
      updateKind: input.status ?? 'INVESTIGATING',
      body: input.summary,
      postedBy: input.createdBy,
    });
    const created = await this.get(id);
    // Trip provider circuits for affected (provider × channel) tuples if
    // this is a PROVIDER outage at trip-worthy severity. Best-effort: a
    // failover-side error must not block outage creation.
    await this.propagateToFailover(created, /* previousStatus */ null, /* previousSeverity */ null);
    return created;
  }

  async update(id: string, patch: {
    status?: OutageStatus;
    severity?: Severity;
    affectedChannels?: string[];
    affectedCountries?: string[];
    summary?: string;
    publicVisible?: boolean;
    displayLabel?: string;
  }): Promise<Outage> {
    const cur = await this.get(id);
    const previousStatus = cur.status;
    const previousSeverity = cur.severity;
    const updates: string[] = [`updated_at = now()`];
    const params: unknown[] = [];
    if (patch.status !== undefined) {
      params.push(patch.status);
      updates.push(`status = $${params.length + 1}`);
      if (patch.status === 'RESOLVED') updates.push(`resolved_at = now()`);
    }
    if (patch.severity !== undefined) {
      params.push(patch.severity);
      updates.push(`severity = $${params.length + 1}`);
    }
    if (patch.affectedChannels !== undefined) {
      params.push(patch.affectedChannels);
      updates.push(`affected_channels = $${params.length + 1}::text[]`);
    }
    if (patch.affectedCountries !== undefined) {
      params.push(patch.affectedCountries);
      updates.push(`affected_countries = $${params.length + 1}::text[]`);
    }
    if (patch.summary !== undefined) {
      params.push(patch.summary);
      updates.push(`summary = $${params.length + 1}`);
    }
    if (patch.publicVisible !== undefined) {
      params.push(patch.publicVisible);
      updates.push(`public_visible = $${params.length + 1}`);
    }
    if (patch.displayLabel !== undefined) {
      params.push(patch.displayLabel);
      updates.push(`display_label = $${params.length + 1}`);
    }
    if (updates.length === 1) return cur; // no-op
    await this.prisma.$executeRawUnsafe(
      `UPDATE carrier_outages SET ${updates.join(',')} WHERE id = $1::uuid`,
      id, ...params,
    );
    const updated = await this.get(id);
    // Propagate state transitions to provider-failover: opens circuits
    // when severity escalates into PARTIAL_OUTAGE+, closes them when the
    // outage resolves or de-escalates.
    await this.propagateToFailover(updated, previousStatus, previousSeverity);
    return updated;
  }

  async resolve(id: string, finalNote: string, postedBy?: string): Promise<Outage> {
    await this.update(id, { status: 'RESOLVED' });
    await this.postUpdate(id, { updateKind: 'RESOLVED', body: finalNote, postedBy });
    return this.get(id);
  }

  async postUpdate(outageId: string, input: {
    updateKind: UpdateKind;
    body: string;
    postedBy?: string;
  }): Promise<OutageUpdate> {
    if (!input.body || input.body.length < 1) {
      throw new BadRequestException('update body is required');
    }
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO carrier_outage_updates
        (id, outage_id, update_kind, body, posted_by)
       VALUES ($1::uuid, $2::uuid, $3, $4, $5)`,
      id, outageId, input.updateKind, input.body, input.postedBy ?? null,
    );
    // If the update kind is a status transition, propagate to outage row.
    const isStatusKind: UpdateKind[] = ['INVESTIGATING', 'IDENTIFIED', 'MONITORING', 'RESOLVED'];
    if (isStatusKind.includes(input.updateKind)) {
      await this.update(outageId, { status: input.updateKind as OutageStatus });
    }
    const rows = await this.prisma.$queryRawUnsafe<RawUpdate[]>(
      `SELECT * FROM carrier_outage_updates WHERE id = $1::uuid`, id,
    );
    return toUpdate(rows[0]);
  }

  // ---------- Failover propagation ----------------------------------------
  //
  // Translate the outage's (kind, target, severity, status, channels) into
  // force-open / force-close calls on provider-failover. Only PROVIDER-kind
  // outages affect the circuit-breaker table; CARRIER outages are
  // dispatcher-side concerns surfaced via getActiveForRoute(). All calls
  // are best-effort — outage creation must not fail if failover is down.

  private async propagateToFailover(
    outage: Outage,
    previousStatus: OutageStatus | null,
    previousSeverity: Severity | null,
  ): Promise<void> {
    if (outage.kind !== 'PROVIDER') return;
    if (!outage.affectedChannels.length) return; // no channels = nothing to trip

    const wasTripped =
      previousStatus !== null &&
      previousStatus !== 'RESOLVED' &&
      previousSeverity !== null &&
      TRIP_SEVERITIES.has(previousSeverity);
    const isTripped =
      outage.status !== 'RESOLVED' && TRIP_SEVERITIES.has(outage.severity);

    try {
      if (isTripped && !wasTripped) {
        for (const channel of outage.affectedChannels) {
          await this.failover.forceOpenAcrossProjects(
            outage.target,
            channel.toUpperCase(),
            `${outage.severity}: ${outage.displayLabel}`,
          );
        }
      } else if (!isTripped && wasTripped) {
        for (const channel of outage.affectedChannels) {
          await this.failover.forceCloseAcrossProjects(
            outage.target,
            channel.toUpperCase(),
          );
        }
      }
    } catch (err) {
      this.log.warn(
        `failover propagation failed for outage ${outage.id}: ${(err as Error).message}`,
      );
    }
  }
}

// ---------- Row mappers --------------------------------------------------

interface RawOutage {
  id: string; kind: OutageKind; target: string;
  display_label: string;
  status: OutageStatus; severity: Severity;
  affected_channels: string[]; affected_countries: string[];
  summary: string; source: string;
  external_ref: string | null;
  started_at: Date; resolved_at: Date | null;
  public_visible: boolean; created_by: string | null;
  metadata_json: Record<string, unknown>;
  created_at: Date; updated_at: Date;
}
function toOutage(r: RawOutage): Outage {
  return {
    id: r.id, kind: r.kind, target: r.target,
    displayLabel: r.display_label,
    status: r.status, severity: r.severity,
    affectedChannels: r.affected_channels ?? [],
    affectedCountries: r.affected_countries ?? [],
    summary: r.summary, source: r.source,
    externalRef: r.external_ref,
    startedAt: r.started_at.toISOString(),
    resolvedAt: r.resolved_at?.toISOString() ?? null,
    publicVisible: r.public_visible,
    createdBy: r.created_by,
    metadata: r.metadata_json ?? {},
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

interface RawUpdate {
  id: string; outage_id: string;
  update_kind: UpdateKind; body: string;
  posted_by: string | null; created_at: Date;
}
function toUpdate(r: RawUpdate): OutageUpdate {
  return {
    id: r.id, outageId: r.outage_id,
    updateKind: r.update_kind, body: r.body,
    postedBy: r.posted_by,
    createdAt: r.created_at.toISOString(),
  };
}
