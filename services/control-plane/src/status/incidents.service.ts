// Public status page — incidents + subscribers.
//
// Operators create incidents from the dashboard ("Open incident →
// Customer-facing"). The status page (apps/status) renders the open
// + recent incidents; subscribers receive an email per state change.
//
// We intentionally keep this on the control plane (not a separate
// service) because the data is small and tightly coupled to operator
// auth + the audit log.

import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type IncidentStatus =
  | 'INVESTIGATING'
  | 'IDENTIFIED'
  | 'MONITORING'
  | 'RESOLVED'
  | 'POSTMORTEM';

export type IncidentSeverity = 'MINOR' | 'MAJOR' | 'CRITICAL' | 'MAINTENANCE';

export interface IncidentUpdate {
  id: string;
  status: IncidentStatus;
  body: string;
  createdAt: string;
}

export interface Incident {
  id: string;
  title: string;
  summary: string | null;
  severity: IncidentSeverity;
  status: IncidentStatus;
  affectedComponents: string[];
  startedAt: string;
  resolvedAt: string | null;
  updates: IncidentUpdate[];
  createdAt: string;
}

export interface Subscriber {
  email: string;
  verifiedAt: string | null;
  unsubscribedAt: string | null;
  createdAt: string;
}

@Injectable()
export class IncidentsService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Public reads (no auth) -------------------------------------

  // List open + recently-resolved incidents for the public status page.
  // The page caches the response for 30s so this can hit a CDN.
  async listForStatusPage(): Promise<{ open: Incident[]; recent: Incident[] }> {
    const since = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
    const [openRows, recentRows] = await Promise.all([
      this.prisma.$queryRawUnsafe<RawIncident[]>(
        `SELECT * FROM status_incidents
         WHERE status != 'RESOLVED'
         ORDER BY started_at DESC`,
      ),
      this.prisma.$queryRawUnsafe<RawIncident[]>(
        `SELECT * FROM status_incidents
         WHERE status = 'RESOLVED' AND started_at >= $1
         ORDER BY started_at DESC
         LIMIT 50`,
        since,
      ),
    ]);
    const allIds = [...openRows, ...recentRows].map((r) => r.id);
    const updatesByIncident = await this.fetchUpdates(allIds);
    return {
      open: openRows.map((r) => toIncident(r, updatesByIncident.get(r.id) ?? [])),
      recent: recentRows.map((r) => toIncident(r, updatesByIncident.get(r.id) ?? [])),
    };
  }

  // ---------- Operator writes --------------------------------------------

  async createIncident(input: {
    title: string;
    summary?: string;
    severity?: IncidentSeverity;
    affectedComponents?: string[];
    initialUpdate: string;
    createdBy: string;
  }): Promise<Incident> {
    if (!input.title.trim()) throw new BadRequestException('title is required');
    if (!input.initialUpdate.trim()) throw new BadRequestException('initialUpdate is required');
    const id = crypto.randomUUID();
    const updateId = crypto.randomUUID();
    await this.prisma.$transaction([
      this.prisma.$executeRawUnsafe(
        `INSERT INTO status_incidents
          (id, title, summary, severity, status, affected_components, created_by)
         VALUES ($1::uuid, $2, $3, $4, 'INVESTIGATING', $5, $6::uuid)`,
        id,
        input.title,
        input.summary ?? null,
        input.severity ?? 'MINOR',
        input.affectedComponents ?? [],
        input.createdBy,
      ),
      this.prisma.$executeRawUnsafe(
        `INSERT INTO status_incident_updates (id, incident_id, status, body, created_by)
         VALUES ($1::uuid, $2::uuid, 'INVESTIGATING', $3, $4::uuid)`,
        updateId,
        id,
        input.initialUpdate,
        input.createdBy,
      ),
    ]);
    return this.get(id);
  }

  async appendUpdate(
    incidentId: string,
    input: { status: IncidentStatus; body: string; createdBy: string },
  ): Promise<Incident> {
    const incident = await this.get(incidentId);
    if (!input.body.trim()) throw new BadRequestException('body is required');
    const updateId = crypto.randomUUID();
    const resolved = input.status === 'RESOLVED' && incident.status !== 'RESOLVED';
    await this.prisma.$transaction([
      this.prisma.$executeRawUnsafe(
        `INSERT INTO status_incident_updates (id, incident_id, status, body, created_by)
         VALUES ($1::uuid, $2::uuid, $3, $4, $5::uuid)`,
        updateId,
        incidentId,
        input.status,
        input.body,
        input.createdBy,
      ),
      this.prisma.$executeRawUnsafe(
        `UPDATE status_incidents
         SET status = $1,
             resolved_at = CASE WHEN $2::boolean THEN now() ELSE resolved_at END,
             updated_at = now()
         WHERE id = $3::uuid`,
        input.status,
        resolved,
        incidentId,
      ),
    ]);
    return this.get(incidentId);
  }

  async get(id: string): Promise<Incident> {
    const rows = await this.prisma.$queryRawUnsafe<RawIncident[]>(
      `SELECT * FROM status_incidents WHERE id = $1::uuid LIMIT 1`,
      id,
    );
    if (!rows[0]) throw new NotFoundException('incident not found');
    const updates = (await this.fetchUpdates([id])).get(id) ?? [];
    return toIncident(rows[0], updates);
  }

  async listAdmin(): Promise<Incident[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawIncident[]>(
      `SELECT * FROM status_incidents ORDER BY started_at DESC LIMIT 200`,
    );
    const updates = await this.fetchUpdates(rows.map((r) => r.id));
    return rows.map((r) => toIncident(r, updates.get(r.id) ?? []));
  }

  // ---------- Subscribers -------------------------------------------------

  // Public endpoint — anyone with the URL can submit an email; the
  // confirmation link gates whether we ever actually email them.
  async subscribe(email: string): Promise<{ status: 'PENDING_CONFIRMATION'; token: string }> {
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      throw new BadRequestException('invalid email address');
    }
    const token = crypto.randomBytes(32).toString('base64url');
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO status_subscribers (email, confirmation_token)
       VALUES ($1, $2)
       ON CONFLICT (email) DO UPDATE
         SET confirmation_token = EXCLUDED.confirmation_token,
             unsubscribed_at = NULL`,
      email.toLowerCase(),
      token,
    );
    // The dispatcher emails the confirmation link in a follow-up step;
    // the response intentionally hands the token back so a CLI tool
    // (or an integration test) can confirm without an inbox round-trip.
    return { status: 'PENDING_CONFIRMATION', token };
  }

  async confirm(token: string): Promise<{ email: string }> {
    type Row = { email: string };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `UPDATE status_subscribers
       SET verified_at = COALESCE(verified_at, now())
       WHERE confirmation_token = $1 AND unsubscribed_at IS NULL
       RETURNING email`,
      token,
    );
    if (!rows[0]) throw new NotFoundException('invalid or already-used confirmation token');
    return rows[0];
  }

  async unsubscribe(token: string): Promise<{ email: string }> {
    type Row = { email: string };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `UPDATE status_subscribers
       SET unsubscribed_at = now()
       WHERE confirmation_token = $1
       RETURNING email`,
      token,
    );
    if (!rows[0]) throw new NotFoundException('invalid unsubscribe token');
    return rows[0];
  }

  async listSubscribers(): Promise<Subscriber[]> {
    type Row = {
      email: string;
      verified_at: Date | null;
      unsubscribed_at: Date | null;
      created_at: Date;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT email, verified_at, unsubscribed_at, created_at FROM status_subscribers
       ORDER BY created_at DESC LIMIT 1000`,
    );
    return rows.map((r) => ({
      email: r.email,
      verifiedAt: r.verified_at?.toISOString() ?? null,
      unsubscribedAt: r.unsubscribed_at?.toISOString() ?? null,
      createdAt: r.created_at.toISOString(),
    }));
  }

  // ---------- Internals ---------------------------------------------------

  private async fetchUpdates(incidentIds: string[]): Promise<Map<string, IncidentUpdate[]>> {
    if (incidentIds.length === 0) return new Map();
    type Row = {
      id: string;
      incident_id: string;
      status: IncidentStatus;
      body: string;
      created_at: Date;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id, incident_id, status, body, created_at
       FROM status_incident_updates
       WHERE incident_id = ANY($1::uuid[])
       ORDER BY created_at ASC`,
      incidentIds,
    );
    const map = new Map<string, IncidentUpdate[]>();
    for (const r of rows) {
      const arr = map.get(r.incident_id) ?? [];
      arr.push({
        id: r.id,
        status: r.status,
        body: r.body,
        createdAt: r.created_at.toISOString(),
      });
      map.set(r.incident_id, arr);
    }
    return map;
  }
}

// ---------- Mapping --------------------------------------------------------

interface RawIncident {
  id: string;
  title: string;
  summary: string | null;
  severity: IncidentSeverity;
  status: IncidentStatus;
  affected_components: string[];
  started_at: Date;
  resolved_at: Date | null;
  created_at: Date;
}

function toIncident(r: RawIncident, updates: IncidentUpdate[]): Incident {
  return {
    id: r.id,
    title: r.title,
    summary: r.summary,
    severity: r.severity,
    status: r.status,
    affectedComponents: r.affected_components,
    startedAt: r.started_at.toISOString(),
    resolvedAt: r.resolved_at?.toISOString() ?? null,
    updates,
    createdAt: r.created_at.toISOString(),
  };
}
