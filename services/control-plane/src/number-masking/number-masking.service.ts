// Number masking proxy — anonymized two-party conversation orchestration.
//
// The pool of proxy numbers is platform-managed; tenants allocate sessions
// against the pool. When a session is created we lease a number — the
// least-recently-released one in the requested country with the right
// capabilities, that hasn't been used between the same (partyA, partyB)
// pair in the past N days (cooldown). When a session ends, the number
// goes COOLDOWN for the configured cooldown window, then back AVAILABLE.
//
// Dispatcher integration (lives in the voice/SMS dispatcher, not here):
//   • Inbound call/SMS to a proxy number → look up the ACTIVE session by
//     proxy_number, match incoming party to A or B, bridge to the other.
//   • Inbound from a NON-participant → reject + log a BLOCKED event.
//   • Outbound from one party to the proxy → looks up the session, swaps
//     caller-id to the proxy, delivers to the other party.

import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type SessionStatus = 'ACTIVE' | 'EXPIRED' | 'TERMINATED';
export type NumberStatus = 'AVAILABLE' | 'IN_USE' | 'COOLDOWN' | 'RETIRED';
export type EventKind = 'SMS' | 'VOICE' | 'MMS' | 'BLOCKED';
export type EventDirection = 'A_TO_B' | 'B_TO_A' | 'OUTSIDER';
export type EventOutcome = 'BRIDGED' | 'REJECTED' | 'FAILED';

export interface ProxyNumber {
  id: string;
  phoneNumber: string;
  countryCode: string;
  capabilities: string[];
  status: NumberStatus;
  lastReleasedAt: string | null;
  createdAt: string;
}

export interface ProxySession {
  id: string;
  tenantId: string;
  projectId: string;
  proxyNumberId: string;
  proxyNumber: string;
  partyARef: string;
  partyANumber: string;
  partyBRef: string;
  partyBNumber: string;
  recordCalls: boolean;
  status: SessionStatus;
  expiresAt: string;
  terminatedAt: string | null;
  terminationReason: string | null;
  createdAt: string;
}

export interface ProxyEvent {
  id: string;
  sessionId: string;
  eventKind: EventKind;
  direction: EventDirection;
  fromNumber: string | null;
  toNumber: string | null;
  durationSec: number | null;
  outcome: EventOutcome;
  occurredAt: string;
}

const COOLDOWN_HOURS = 24; // proxy number sits idle this long before reuse
const PAIR_COOLDOWN_DAYS = 7; // same pair can't be assigned the same proxy

@Injectable()
export class NumberMaskingService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Pool management --------------------------------------------

  async listPool(filter: { countryCode?: string; status?: NumberStatus } = {}): Promise<ProxyNumber[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter.countryCode) {
      params.push(filter.countryCode);
      clauses.push(`country_code = $${params.length}`);
    }
    if (filter.status) {
      params.push(filter.status);
      clauses.push(`status = $${params.length}`);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = await this.prisma.$queryRawUnsafe<RawNumber[]>(
      `SELECT * FROM proxy_pool_numbers ${where}
        ORDER BY country_code, phone_number LIMIT 1000`,
      ...params,
    );
    return rows.map(toNumber);
  }

  async addNumber(input: {
    phoneNumber: string;
    countryCode: string;
    capabilities?: string[];
  }): Promise<ProxyNumber> {
    if (!/^\+[1-9]\d{6,14}$/.test(input.phoneNumber)) {
      throw new BadRequestException('phoneNumber must be E.164');
    }
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO proxy_pool_numbers (id, phone_number, country_code, capabilities)
       VALUES ($1::uuid, $2, $3, $4::text[])`,
      id, input.phoneNumber, input.countryCode.toUpperCase(),
      input.capabilities ?? ['SMS', 'VOICE'],
    );
    const rows = await this.prisma.$queryRawUnsafe<RawNumber[]>(
      `SELECT * FROM proxy_pool_numbers WHERE id = $1::uuid`, id,
    );
    return toNumber(rows[0]);
  }

  async retireNumber(id: string): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE proxy_pool_numbers SET status = 'RETIRED', updated_at = now()
        WHERE id = $1::uuid`,
      id,
    );
  }

  // Cooldown sweep — called by cron. Flips COOLDOWN numbers back to
  // AVAILABLE once their cooldown window has elapsed.
  async sweepCooldown(): Promise<{ released: number }> {
    const result = await this.prisma.$executeRawUnsafe(
      `UPDATE proxy_pool_numbers
         SET status = 'AVAILABLE', updated_at = now()
       WHERE status = 'COOLDOWN'
         AND last_released_at < now() - INTERVAL '${COOLDOWN_HOURS} hours'`,
    );
    return { released: result };
  }

  // ---------- Session lifecycle ------------------------------------------

  async createSession(input: {
    tenantId: string;
    projectId: string;
    partyARef: string;
    partyANumber: string;
    partyBRef: string;
    partyBNumber: string;
    countryCode?: string;
    capabilities?: string[];
    recordCalls?: boolean;
    expiresAt: string;
  }): Promise<ProxySession> {
    if (!/^\+[1-9]\d{6,14}$/.test(input.partyANumber)) {
      throw new BadRequestException('partyANumber must be E.164');
    }
    if (!/^\+[1-9]\d{6,14}$/.test(input.partyBNumber)) {
      throw new BadRequestException('partyBNumber must be E.164');
    }
    if (input.partyANumber === input.partyBNumber) {
      throw new BadRequestException('parties must be different numbers');
    }
    const expiresAt = new Date(input.expiresAt);
    if (Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() <= Date.now()) {
      throw new BadRequestException('expiresAt must be a future ISO timestamp');
    }
    const proxy = await this.leaseNumber({
      countryCode: input.countryCode,
      capabilities: input.capabilities ?? ['VOICE', 'SMS'],
      partyANumber: input.partyANumber,
      partyBNumber: input.partyBNumber,
    });

    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO proxy_sessions_v2
        (id, tenant_id, project_id, proxy_number_id, proxy_number,
         party_a_ref, party_a_number, party_b_ref, party_b_number,
         record_calls, expires_at)
       VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5,$6,$7,$8,$9,$10,$11)`,
      id, input.tenantId, input.projectId,
      proxy.id, proxy.phoneNumber,
      input.partyARef, input.partyANumber,
      input.partyBRef, input.partyBNumber,
      input.recordCalls ?? false, expiresAt,
    );
    return this.getSession(input.tenantId, id);
  }

  async getSession(tenantId: string, id: string): Promise<ProxySession> {
    const rows = await this.prisma.$queryRawUnsafe<RawSession[]>(
      `SELECT * FROM proxy_sessions_v2 WHERE tenant_id = $1::uuid AND id = $2::uuid`,
      tenantId, id,
    );
    if (!rows.length) throw new NotFoundException(`session ${id} not found`);
    return toSession(rows[0]);
  }

  async listSessions(tenantId: string, projectId: string, filter: {
    status?: SessionStatus;
  } = {}): Promise<ProxySession[]> {
    const params: unknown[] = [tenantId, projectId];
    const clauses = [`tenant_id = $1::uuid`, `project_id = $2::uuid`];
    if (filter.status) {
      params.push(filter.status);
      clauses.push(`status = $${params.length}`);
    }
    const rows = await this.prisma.$queryRawUnsafe<RawSession[]>(
      `SELECT * FROM proxy_sessions_v2 WHERE ${clauses.join(' AND ')}
        ORDER BY created_at DESC LIMIT 500`,
      ...params,
    );
    return rows.map(toSession);
  }

  async terminate(tenantId: string, id: string, reason: string): Promise<ProxySession> {
    const session = await this.getSession(tenantId, id);
    if (session.status !== 'ACTIVE') {
      throw new BadRequestException(`session ${id} is ${session.status}; cannot terminate`);
    }
    await this.prisma.$executeRawUnsafe(
      `UPDATE proxy_sessions_v2
         SET status = 'TERMINATED', terminated_at = now(), termination_reason = $1
       WHERE id = $2::uuid`,
      reason, id,
    );
    await this.releaseNumber(session.proxyNumberId);
    return this.getSession(tenantId, id);
  }

  // Cron sweep: any ACTIVE session past expires_at flips EXPIRED and
  // releases its proxy back to COOLDOWN.
  async sweepExpired(): Promise<{ expired: number }> {
    const rows = await this.prisma.$queryRawUnsafe<{ proxy_number_id: string }[]>(
      `WITH expired AS (
         UPDATE proxy_sessions_v2
            SET status = 'EXPIRED', terminated_at = now(),
                termination_reason = 'expires_at reached'
          WHERE status = 'ACTIVE' AND expires_at < now()
          RETURNING proxy_number_id
       )
       SELECT proxy_number_id FROM expired`,
    );
    for (const r of rows) await this.releaseNumber(r.proxy_number_id);
    return { expired: rows.length };
  }

  // ---------- Bridging / event logging (dispatcher RPCs) -----------------

  // Dispatcher entry: an inbound message hit the proxy. Match it to a
  // session and decide where it should go. Returns either a bridge
  // instruction or a rejection.
  async lookupBridge(input: {
    proxyNumber: string;
    callingParty: string;
  }): Promise<
    | { matched: true; sessionId: string; targetNumber: string; direction: EventDirection; recordCalls: boolean }
    | { matched: false; reason: string }
  > {
    const rows = await this.prisma.$queryRawUnsafe<RawSession[]>(
      `SELECT * FROM proxy_sessions_v2
        WHERE proxy_number = $1 AND status = 'ACTIVE'
        ORDER BY created_at DESC
        LIMIT 1`,
      input.proxyNumber,
    );
    if (!rows.length) return { matched: false, reason: 'no_active_session_for_proxy' };
    const s = rows[0];
    if (input.callingParty === s.party_a_number) {
      return {
        matched: true, sessionId: s.id,
        targetNumber: s.party_b_number,
        direction: 'A_TO_B', recordCalls: s.record_calls,
      };
    }
    if (input.callingParty === s.party_b_number) {
      return {
        matched: true, sessionId: s.id,
        targetNumber: s.party_a_number,
        direction: 'B_TO_A', recordCalls: s.record_calls,
      };
    }
    return { matched: false, reason: 'caller_not_a_participant' };
  }

  async recordEvent(input: {
    sessionId: string;
    eventKind: EventKind;
    direction: EventDirection;
    fromNumber?: string;
    toNumber?: string;
    durationSec?: number;
    bodyEnc?: string;
    recordingKey?: string;
    outcome: EventOutcome;
  }): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO proxy_session_events
        (id, session_id, event_kind, direction, from_number, to_number,
         duration_sec, body_enc, recording_key, outcome)
       VALUES (gen_random_uuid(), $1::uuid, $2, $3, $4, $5, $6, $7, $8, $9)`,
      input.sessionId, input.eventKind, input.direction,
      input.fromNumber ?? null, input.toNumber ?? null,
      input.durationSec ?? null,
      input.bodyEnc ?? null, input.recordingKey ?? null,
      input.outcome,
    );
  }

  async listEvents(tenantId: string, sessionId: string): Promise<ProxyEvent[]> {
    await this.getSession(tenantId, sessionId);
    const rows = await this.prisma.$queryRawUnsafe<RawEvent[]>(
      `SELECT * FROM proxy_session_events WHERE session_id = $1::uuid
        ORDER BY occurred_at ASC LIMIT 1000`,
      sessionId,
    );
    return rows.map(toEvent);
  }

  // ---------- Internal: lease + release pool numbers ---------------------

  private async leaseNumber(input: {
    countryCode?: string;
    capabilities: string[];
    partyANumber: string;
    partyBNumber: string;
  }): Promise<ProxyNumber> {
    // Prefer the least-recently-released AVAILABLE number with the right
    // capabilities, that hasn't been used between this pair in cooldown.
    const params: unknown[] = [input.partyANumber, input.partyBNumber];
    let countryClause = '';
    if (input.countryCode) {
      params.push(input.countryCode.toUpperCase());
      countryClause = `AND p.country_code = $${params.length}`;
    }
    params.push(input.capabilities);
    const capsParam = `$${params.length}`;
    const rows = await this.prisma.$queryRawUnsafe<RawNumber[]>(
      `SELECT p.* FROM proxy_pool_numbers p
        WHERE p.status = 'AVAILABLE'
          AND p.capabilities @> ${capsParam}::text[]
          ${countryClause}
          AND NOT EXISTS (
            SELECT 1 FROM proxy_sessions_v2 s
             WHERE s.proxy_number_id = p.id
               AND ((s.party_a_number = $1 AND s.party_b_number = $2)
                 OR (s.party_a_number = $2 AND s.party_b_number = $1))
               AND s.created_at > now() - INTERVAL '${PAIR_COOLDOWN_DAYS} days'
          )
        ORDER BY p.last_released_at NULLS FIRST, p.phone_number
        LIMIT 1
        FOR UPDATE SKIP LOCKED`,
      ...params,
    );
    if (!rows.length) {
      throw new BadRequestException('no available proxy number matching the request');
    }
    await this.prisma.$executeRawUnsafe(
      `UPDATE proxy_pool_numbers SET status = 'IN_USE', updated_at = now()
        WHERE id = $1::uuid`,
      rows[0].id,
    );
    return toNumber({ ...rows[0], status: 'IN_USE' });
  }

  private async releaseNumber(numberId: string): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE proxy_pool_numbers
         SET status = 'COOLDOWN',
             last_released_at = now(),
             updated_at = now()
       WHERE id = $1::uuid AND status = 'IN_USE'`,
      numberId,
    );
  }
}

// ---------- Row mappers --------------------------------------------------

interface RawNumber {
  id: string; phone_number: string; country_code: string;
  capabilities: string[]; status: NumberStatus;
  last_released_at: Date | null; created_at: Date;
}
function toNumber(r: RawNumber): ProxyNumber {
  return {
    id: r.id, phoneNumber: r.phone_number,
    countryCode: r.country_code,
    capabilities: r.capabilities ?? [],
    status: r.status,
    lastReleasedAt: r.last_released_at?.toISOString() ?? null,
    createdAt: r.created_at.toISOString(),
  };
}

interface RawSession {
  id: string; tenant_id: string; project_id: string;
  proxy_number_id: string; proxy_number: string;
  party_a_ref: string; party_a_number: string;
  party_b_ref: string; party_b_number: string;
  record_calls: boolean; status: SessionStatus;
  expires_at: Date; terminated_at: Date | null;
  termination_reason: string | null;
  created_at: Date;
}
function toSession(r: RawSession): ProxySession {
  return {
    id: r.id, tenantId: r.tenant_id, projectId: r.project_id,
    proxyNumberId: r.proxy_number_id, proxyNumber: r.proxy_number,
    partyARef: r.party_a_ref, partyANumber: r.party_a_number,
    partyBRef: r.party_b_ref, partyBNumber: r.party_b_number,
    recordCalls: r.record_calls, status: r.status,
    expiresAt: r.expires_at.toISOString(),
    terminatedAt: r.terminated_at?.toISOString() ?? null,
    terminationReason: r.termination_reason,
    createdAt: r.created_at.toISOString(),
  };
}

interface RawEvent {
  id: string; session_id: string;
  event_kind: EventKind; direction: EventDirection;
  from_number: string | null; to_number: string | null;
  duration_sec: number | null;
  outcome: EventOutcome; occurred_at: Date;
}
function toEvent(r: RawEvent): ProxyEvent {
  return {
    id: r.id, sessionId: r.session_id,
    eventKind: r.event_kind, direction: r.direction,
    fromNumber: r.from_number, toNumber: r.to_number,
    durationSec: r.duration_sec,
    outcome: r.outcome,
    occurredAt: r.occurred_at.toISOString(),
  };
}
