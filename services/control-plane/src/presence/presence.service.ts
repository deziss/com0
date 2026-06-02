// In-app presence service.
//
// "Is Alice online?" / "Is the customer typing?" — both are the same
// shape: actor reports a heartbeat with a status, the rest of the
// platform asks "what's the latest". In production this is Redis-first
// (sub-ms reads), with a Postgres mirror for cross-replica reads when
// the cache is cold + a 24h beat log for MAU analytics.
//
// TTL semantics: every heartbeat sets `expires_at = now + ttl`. The
// scheduler sweeps expired rows so a process that crashed without
// posting OFFLINE flips back to OFFLINE automatically. Default TTL is
// 60s for ONLINE/IDLE, 8s for TYPING.
//
// We deliberately make presence eventually-consistent — the Postgres
// mirror is the slow path. The realtime gateway maintains its own
// Redis mirror and broadcasts presence diffs over WebSocket.

import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';

export type ActorKind = 'USER' | 'CONTACT' | 'AGENT';
export type PresenceStatus = 'ONLINE' | 'IDLE' | 'OFFLINE' | 'TYPING';

export interface PresenceRecord {
  tenantId: string;
  actorId: string;
  actorKind: ActorKind;
  status: PresenceStatus;
  scopeConversationId: string | null;
  metadata: Record<string, unknown>;
  lastHeartbeatAt: string;
  expiresAt: string;
}

const ONLINE_TTL_MS = 60 * 1000;
const TYPING_TTL_MS = 8 * 1000;

@Injectable()
export class PresenceService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Heartbeat ---------------------------------------------------

  async heartbeat(input: {
    tenantId: string;
    actorId: string;
    actorKind: ActorKind;
    status: PresenceStatus;
    scopeConversationId?: string;
    metadata?: Record<string, unknown>;
  }): Promise<PresenceRecord> {
    if (input.status === 'TYPING' && !input.scopeConversationId) {
      throw new BadRequestException('TYPING requires scopeConversationId');
    }
    const ttl = input.status === 'TYPING' ? TYPING_TTL_MS : ONLINE_TTL_MS;
    const expiresAt = new Date(Date.now() + ttl);

    const updated = await this.prisma.$executeRawUnsafe(
      `UPDATE presence_state
       SET actor_kind = $3,
           status = $4,
           metadata = $6::jsonb,
           last_heartbeat_at = now(),
           expires_at = $7
       WHERE tenant_id = $1::uuid
         AND actor_id = $2::uuid
         AND COALESCE(scope_conversation_id, '00000000-0000-0000-0000-000000000000'::uuid) =
             COALESCE($5::uuid, '00000000-0000-0000-0000-000000000000'::uuid)`,
      input.tenantId,
      input.actorId,
      input.actorKind,
      input.status,
      input.scopeConversationId ?? null,
      JSON.stringify(input.metadata ?? {}),
      expiresAt,
    );

    if (updated === 0) {
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO presence_state
           (tenant_id, actor_id, actor_kind, status, scope_conversation_id,
            metadata, last_heartbeat_at, expires_at)
         VALUES ($1::uuid, $2::uuid, $3, $4, $5::uuid, $6::jsonb, now(), $7)`,
        input.tenantId,
        input.actorId,
        input.actorKind,
        input.status,
        input.scopeConversationId ?? null,
        JSON.stringify(input.metadata ?? {}),
        expiresAt,
      );
    }

    // Append-only beat log — fire-and-forget; if the insert fails (e.g.
    // table missing during migration), the state row is still authoritative.
    await this.prisma
      .$executeRawUnsafe(
        `INSERT INTO presence_heartbeats
           (tenant_id, actor_id, actor_kind, status, scope_conversation_id)
         VALUES ($1::uuid, $2::uuid, $3, $4, $5::uuid)`,
        input.tenantId,
        input.actorId,
        input.actorKind,
        input.status,
        input.scopeConversationId ?? null,
      )
      .catch(() => undefined);

    return (await this.getState({
      tenantId: input.tenantId,
      actorId: input.actorId,
      scopeConversationId: input.scopeConversationId,
    }))!;
  }

  // Explicit offline call. The client SHOULD invoke this on tab close,
  // but the TTL sweep handles the "they crashed" case.
  async setOffline(input: {
    tenantId: string;
    actorId: string;
    scopeConversationId?: string;
  }): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE presence_state
       SET status = 'OFFLINE',
           expires_at = now()
       WHERE tenant_id = $1::uuid
         AND actor_id = $2::uuid
         AND COALESCE(scope_conversation_id, '00000000-0000-0000-0000-000000000000'::uuid) =
             COALESCE($3::uuid, '00000000-0000-0000-0000-000000000000'::uuid)`,
      input.tenantId,
      input.actorId,
      input.scopeConversationId ?? null,
    );
  }

  // ---------- Read --------------------------------------------------------

  async getState(input: {
    tenantId: string;
    actorId: string;
    scopeConversationId?: string;
  }): Promise<PresenceRecord | null> {
    const [row] = await this.prisma.$queryRawUnsafe<RawState[]>(
      `SELECT * FROM presence_state
       WHERE tenant_id = $1::uuid
         AND actor_id = $2::uuid
         AND COALESCE(scope_conversation_id, '00000000-0000-0000-0000-000000000000'::uuid) =
             COALESCE($3::uuid, '00000000-0000-0000-0000-000000000000'::uuid)`,
      input.tenantId,
      input.actorId,
      input.scopeConversationId ?? null,
    );
    if (!row) return null;
    if (row.expires_at.getTime() <= Date.now() && row.status !== 'OFFLINE') {
      return toState({ ...row, status: 'OFFLINE' });
    }
    return toState(row);
  }

  // Bulk lookup — the dashboard uses this when listing team members /
  // contacts so it can render the green-dot indicator.
  async bulkStates(input: {
    tenantId: string;
    actorIds: string[];
  }): Promise<Record<string, PresenceRecord>> {
    if (input.actorIds.length === 0) return {};
    const rows = await this.prisma.$queryRawUnsafe<RawState[]>(
      `SELECT * FROM presence_state
       WHERE tenant_id = $1::uuid
         AND actor_id = ANY($2::uuid[])
         AND scope_conversation_id IS NULL`,
      input.tenantId,
      input.actorIds,
    );
    const out: Record<string, PresenceRecord> = {};
    for (const row of rows) {
      const stale = row.expires_at.getTime() <= Date.now() && row.status !== 'OFFLINE';
      out[row.actor_id] = toState(stale ? { ...row, status: 'OFFLINE' } : row);
    }
    return out;
  }

  async typingInConversation(input: {
    tenantId: string;
    conversationId: string;
  }): Promise<PresenceRecord[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawState[]>(
      `SELECT * FROM presence_state
       WHERE tenant_id = $1::uuid
         AND scope_conversation_id = $2::uuid
         AND status = 'TYPING'
         AND expires_at > now()`,
      input.tenantId,
      input.conversationId,
    );
    return rows.map(toState);
  }

  async onlineCountByKind(tenantId: string): Promise<Record<ActorKind, number>> {
    type Row = { actor_kind: ActorKind; count: bigint };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT actor_kind, COUNT(DISTINCT actor_id)::bigint AS count
       FROM presence_state
       WHERE tenant_id = $1::uuid
         AND status IN ('ONLINE','TYPING')
         AND expires_at > now()
       GROUP BY actor_kind`,
      tenantId,
    );
    const out: Record<ActorKind, number> = { USER: 0, CONTACT: 0, AGENT: 0 };
    for (const r of rows) out[r.actor_kind] = Number(r.count);
    return out;
  }

  // ---------- Sweeps ------------------------------------------------------

  async sweepExpired(): Promise<{ flippedOffline: number; beatsDeleted: number }> {
    const flipped = await this.prisma.$executeRawUnsafe(
      `UPDATE presence_state
       SET status = 'OFFLINE'
       WHERE expires_at <= now() AND status <> 'OFFLINE'`,
    );
    const beatsDeleted = await this.prisma.$executeRawUnsafe(
      `DELETE FROM presence_heartbeats WHERE recorded_at < now() - INTERVAL '24 hours'`,
    );
    return { flippedOffline: flipped, beatsDeleted };
  }
}

interface RawState {
  tenant_id: string;
  actor_id: string;
  actor_kind: ActorKind;
  status: PresenceStatus;
  scope_conversation_id: string | null;
  metadata: Record<string, unknown>;
  last_heartbeat_at: Date;
  expires_at: Date;
}

function toState(r: RawState): PresenceRecord {
  return {
    tenantId: r.tenant_id,
    actorId: r.actor_id,
    actorKind: r.actor_kind,
    status: r.status,
    scopeConversationId: r.scope_conversation_id,
    metadata: r.metadata,
    lastHeartbeatAt: r.last_heartbeat_at.toISOString(),
    expiresAt: r.expires_at.toISOString(),
  };
}
