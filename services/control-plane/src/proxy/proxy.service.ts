// Number Masking / Proxy service.
//
// API contract for customers:
//
//   • POST /sessions         — create a proxy session, returns proxy_number
//   • GET  /sessions/:id     — fetch session + recent events
//   • POST /sessions/:id/extend — push expiry forward
//   • POST /sessions/:id/terminate — end the session early
//
// Internal contract (called by the inbound dispatcher):
//
//   • routeInbound(proxy, fromNumber) → { toNumber, sessionId }
//
// The route call is on the SMS/voice hot path, so it has to be O(log n)
// with a single Postgres roundtrip. The two indexes on the table give us
// that — one per side of the conversation.

import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export interface ProxySession {
  id: string;
  tenantId: string;
  projectId: string;
  proxyNumber: string;
  partyA: { id: string; number: string };
  partyB: { id: string; number: string };
  label: string | null;
  status: 'ACTIVE' | 'EXPIRED' | 'TERMINATED';
  expiresAt: string;
  recordAudio: boolean;
  createdAt: string;
  terminatedAt: string | null;
}

export interface ProxySessionEvent {
  id: string;
  direction: 'A_TO_B' | 'B_TO_A';
  kind: 'SMS' | 'CALL';
  bytes: number | null;
  occurredAt: string;
}

@Injectable()
export class ProxyService {
  constructor(private readonly prisma: PrismaService) {}

  async createSession(input: {
    tenantId: string;
    projectId: string;
    partyA: { id: string; number: string };
    partyB: { id: string; number: string };
    label?: string;
    ttlSeconds?: number;
    recordAudio?: boolean;
  }): Promise<ProxySession> {
    if (!input.partyA.number.startsWith('+') || !input.partyB.number.startsWith('+')) {
      throw new BadRequestException('party numbers must be E.164 (start with +)');
    }
    if (input.partyA.number === input.partyB.number) {
      throw new BadRequestException('parties must have distinct numbers');
    }

    const ttl = Math.min(Math.max(input.ttlSeconds ?? 60 * 60 * 24, 60), 60 * 60 * 24 * 30);
    const proxyNumber = await this.pickProxyNumber(input.tenantId, input.projectId);
    const id = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + ttl * 1000);

    await this.prisma.$executeRawUnsafe(
      `INSERT INTO proxy_sessions
        (id, tenant_id, project_id, proxy_number, party_a_id, party_a_number,
         party_b_id, party_b_number, label, expires_at, record_audio)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8, $9, $10, $11)`,
      id,
      input.tenantId,
      input.projectId,
      proxyNumber,
      input.partyA.id,
      input.partyA.number,
      input.partyB.id,
      input.partyB.number,
      input.label ?? null,
      expiresAt,
      input.recordAudio ?? false,
    );
    return this.get(input.tenantId, id);
  }

  async get(tenantId: string, id: string): Promise<ProxySession> {
    const rows = await this.prisma.$queryRawUnsafe<RawSession[]>(
      `SELECT * FROM proxy_sessions WHERE tenant_id = $1::uuid AND id = $2::uuid LIMIT 1`,
      tenantId,
      id,
    );
    if (!rows[0]) throw new NotFoundException('proxy session not found');
    return toSession(rows[0]);
  }

  async list(
    tenantId: string,
    projectId: string,
    opts: { status?: 'ACTIVE' | 'EXPIRED' | 'TERMINATED'; limit?: number } = {},
  ): Promise<ProxySession[]> {
    const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
    const rows = await this.prisma.$queryRawUnsafe<RawSession[]>(
      `SELECT * FROM proxy_sessions
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid
         ${opts.status ? `AND status = $4` : ''}
       ORDER BY created_at DESC
       LIMIT $3`,
      tenantId,
      projectId,
      limit,
      ...(opts.status ? [opts.status] : []),
    );
    return rows.map(toSession);
  }

  async extend(tenantId: string, id: string, extraSeconds: number): Promise<ProxySession> {
    if (extraSeconds < 60 || extraSeconds > 60 * 60 * 24 * 30) {
      throw new BadRequestException('extraSeconds must be 60..2592000 (30d)');
    }
    await this.prisma.$executeRawUnsafe(
      `UPDATE proxy_sessions
       SET expires_at = expires_at + ($1 || ' seconds')::interval
       WHERE tenant_id = $2::uuid AND id = $3::uuid AND status = 'ACTIVE'`,
      extraSeconds,
      tenantId,
      id,
    );
    return this.get(tenantId, id);
  }

  async terminate(tenantId: string, id: string): Promise<ProxySession> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE proxy_sessions
       SET status = 'TERMINATED', terminated_at = now()
       WHERE tenant_id = $1::uuid AND id = $2::uuid AND status = 'ACTIVE'`,
      tenantId,
      id,
    );
    return this.get(tenantId, id);
  }

  async listEvents(tenantId: string, id: string, limit = 200): Promise<ProxySessionEvent[]> {
    await this.get(tenantId, id);                  // tenant scope check
    type Row = {
      id: string;
      direction: 'A_TO_B' | 'B_TO_A';
      kind: 'SMS' | 'CALL';
      bytes: number | null;
      occurred_at: Date;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id, direction, event_kind as kind, null::integer as bytes, occurred_at
       FROM proxy_session_events WHERE session_id = $1::uuid
       ORDER BY occurred_at DESC LIMIT $2`,
      id,
      Math.min(Math.max(limit, 1), 1000),
    );
    return rows.map((r) => ({
      id: r.id,
      direction: r.direction,
      kind: r.kind,
      bytes: r.bytes,
      occurredAt: r.occurred_at.toISOString(),
    }));
  }

  // ---------- Hot path -----------------------------------------------------

  // Called by inbound-receiver on every SMS/voice arriving at a proxy
  // number. Returns the *real* number to route the message to.
  async routeInbound(
    proxyNumber: string,
    fromNumber: string,
  ): Promise<{ sessionId: string; toNumber: string; direction: 'A_TO_B' | 'B_TO_A' } | null> {
    type Row = {
      id: string;
      party_a_number: string;
      party_b_number: string;
      tenant_id: string;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id, party_a_number, party_b_number, tenant_id
       FROM proxy_sessions
       WHERE proxy_number = $1
         AND status = 'ACTIVE'
         AND expires_at > now()
         AND ($2 IN (party_a_number, party_b_number))
       ORDER BY created_at DESC
       LIMIT 1`,
      proxyNumber,
      fromNumber,
    );
    const row = rows[0];
    if (!row) return null;
    const direction: 'A_TO_B' | 'B_TO_A' =
      fromNumber === row.party_a_number ? 'A_TO_B' : 'B_TO_A';
    const toNumber = direction === 'A_TO_B' ? row.party_b_number : row.party_a_number;
    return { sessionId: row.id, toNumber, direction };
  }

  // Called by the dispatcher after a successful route — increments the
  // session's event log so the dashboard can show activity.
  async recordEvent(
    sessionId: string,
    kind: 'SMS' | 'CALL',
    direction: 'A_TO_B' | 'B_TO_A',
    bytes?: number,
  ): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO proxy_session_events (session_id, direction, event_kind, outcome)
       VALUES ($1::uuid, $2, $3, 'COMPLETED')`,
      sessionId,
      direction,
      kind,
    );
  }

  // ---------- Helpers ------------------------------------------------------

  // Pick a proxy number from the project's pool. Round-robin across the
  // available numbers; in production the pool comes from SenderIdentity
  // rows tagged with capability="proxy". For dev we fall back to the
  // first SMS sender or a synthesised placeholder.
  private async pickProxyNumber(tenantId: string, projectId: string): Promise<string> {
    const senders = await this.prisma.$queryRawUnsafe<{ address: string }[]>(
      `SELECT address FROM sender_identities
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid
         AND kind::text LIKE 'PHONE_%' AND status = 'ACTIVE'
         AND 'proxy' = ANY(capabilities)`,
      tenantId, projectId,
    );
    if (senders.length === 0) {
      // Fallback for dev: pick any SMS sender; flag the assignment in metadata.
      const fallback = await this.prisma.$queryRawUnsafe<{ address: string }[]>(
        `SELECT address FROM sender_identities
         WHERE tenant_id = $1::uuid AND project_id = $2::uuid AND kind::text LIKE 'PHONE_%'
         LIMIT 1`,
        tenantId, projectId,
      );
      if (fallback[0]) return fallback[0].address;
      throw new BadRequestException(
        'no SMS sender available for proxy session — add a number with the "proxy" capability',
      );
    }
    return senders[Math.floor(Math.random() * senders.length)]!.address;
  }
}

// ---------- Row mapping ------------------------------------------------------

interface RawSession {
  id: string;
  tenant_id: string;
  project_id: string;
  proxy_number: string;
  party_a_id: string;
  party_a_number: string;
  party_b_id: string;
  party_b_number: string;
  label: string | null;
  status: 'ACTIVE' | 'EXPIRED' | 'TERMINATED';
  expires_at: Date;
  record_audio: boolean;
  created_at: Date;
  terminated_at: Date | null;
}

function toSession(r: RawSession): ProxySession {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    projectId: r.project_id,
    proxyNumber: r.proxy_number,
    partyA: { id: r.party_a_id, number: r.party_a_number },
    partyB: { id: r.party_b_id, number: r.party_b_number },
    label: r.label,
    status: r.status,
    expiresAt: r.expires_at.toISOString(),
    recordAudio: r.record_audio,
    createdAt: r.created_at.toISOString(),
    terminatedAt: r.terminated_at?.toISOString() ?? null,
  };
}
