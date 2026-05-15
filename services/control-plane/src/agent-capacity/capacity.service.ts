// Agent capacity + availability for the conversation assigner.
//
// Two surfaces:
//
//   • setAvailability / heartbeat — operator presence wiring. The
//     dashboard's bottom-right pill flips state; the realtime hub
//     bumps the heartbeat every 25s while the operator's tab is open.
//
//   • assignNext — the inbound dispatcher's helper. Picks the
//     least-loaded ONLINE agent whose skills satisfy the routing
//     rule's `requiredSkills` set. Round-robin within a tied load.

import { BadRequestException, Injectable } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type AvailabilityState = 'ONLINE' | 'AWAY' | 'BUSY' | 'OFFLINE';

export interface AgentAvailability {
  userId: string;
  state: AvailabilityState;
  maxConcurrent: number;
  skills: string[];
  openCount: number;
  capacityRemaining: number;
  lastAssignedAt: string | null;
  lastHeartbeatAt: string;
}

@Injectable()
export class AgentCapacityService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Operator presence wiring ----------------------------------

  async setAvailability(input: {
    userId: string;
    tenantId: string;
    projectId: string;
    state: AvailabilityState;
    maxConcurrent?: number;
    skills?: string[];
  }): Promise<AgentAvailability> {
    if (input.maxConcurrent !== undefined && (input.maxConcurrent < 0 || input.maxConcurrent > 200)) {
      throw new BadRequestException('maxConcurrent must be 0..200');
    }
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO agent_availability
        (user_id, tenant_id, project_id, state, max_concurrent, skills, state_changed_at, last_heartbeat_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6::text[], now(), now())
       ON CONFLICT (user_id) DO UPDATE
         SET state = EXCLUDED.state,
             tenant_id = EXCLUDED.tenant_id,
             project_id = EXCLUDED.project_id,
             max_concurrent = COALESCE(EXCLUDED.max_concurrent, agent_availability.max_concurrent),
             skills = COALESCE(EXCLUDED.skills, agent_availability.skills),
             state_changed_at = CASE WHEN EXCLUDED.state != agent_availability.state THEN now() ELSE agent_availability.state_changed_at END,
             last_heartbeat_at = now()`,
      input.userId,
      input.tenantId,
      input.projectId,
      input.state,
      input.maxConcurrent ?? 5,
      input.skills ?? [],
    );
    // Make sure the workload row exists so the assigner doesn't have to
    // upsert on every assign.
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO agent_workload (user_id) VALUES ($1::uuid)
       ON CONFLICT (user_id) DO NOTHING`,
      input.userId,
    );
    return this.get(input.userId);
  }

  async heartbeat(userId: string): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE agent_availability SET last_heartbeat_at = now() WHERE user_id = $1::uuid`,
      userId,
    );
  }

  // The cron sweeper flips ONLINE agents to OFFLINE if their
  // heartbeat is more than 90s stale — covers tab-closed without an
  // explicit sign-out.
  async sweepStale(): Promise<{ flipped: number }> {
    const result = await this.prisma.$executeRawUnsafe<number>(
      `UPDATE agent_availability
       SET state = 'OFFLINE', state_changed_at = now()
       WHERE state IN ('ONLINE','AWAY','BUSY')
         AND last_heartbeat_at < now() - interval '90 seconds'`,
    );
    return { flipped: typeof result === 'number' ? result : 0 };
  }

  // ---------- Round-robin assigner --------------------------------------
  //
  // Returns the userId that should pick up `conversationId`. Bumps the
  // workload counter + records the assignment in one transaction so a
  // concurrent assigner can't double-allocate.

  async assignNext(input: {
    tenantId: string;
    projectId: string;
    conversationId: string;
    requiredSkills?: string[];
  }): Promise<{ userId: string | null; reason: string }> {
    type Row = { user_id: string; open_count: number };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT a.user_id, w.open_count
       FROM agent_availability a
       JOIN agent_workload w ON w.user_id = a.user_id
       WHERE a.tenant_id = $1::uuid AND a.project_id = $2::uuid
         AND a.state = 'ONLINE'
         AND w.open_count < a.max_concurrent
         AND ($3::text[] = ARRAY[]::text[] OR a.skills @> $3::text[])
       ORDER BY w.open_count ASC, w.last_assigned_at ASC NULLS FIRST
       LIMIT 1
       FOR UPDATE OF w SKIP LOCKED`,
      input.tenantId,
      input.projectId,
      input.requiredSkills ?? [],
    );
    const winner = rows[0];
    if (!winner) {
      return { userId: null, reason: 'no online agent has capacity matching the required skills' };
    }
    await this.prisma.$transaction([
      this.prisma.$executeRawUnsafe(
        `UPDATE agent_workload SET open_count = open_count + 1, last_assigned_at = now()
         WHERE user_id = $1::uuid`,
        winner.user_id,
      ),
      this.prisma.$executeRawUnsafe(
        `INSERT INTO agent_conversation_assignments (id, conversation_id, user_id)
         VALUES ($1::uuid, $2::uuid, $3::uuid)`,
        crypto.randomUUID(),
        input.conversationId,
        winner.user_id,
      ),
    ]);
    return { userId: winner.user_id, reason: 'assigned' };
  }

  // Called when a conversation is resolved or reassigned away from an
  // agent. Decrements the workload + closes the assignment row.
  async release(input: { conversationId: string; userId: string }): Promise<void> {
    await this.prisma.$transaction([
      this.prisma.$executeRawUnsafe(
        `UPDATE agent_workload SET open_count = GREATEST(0, open_count - 1)
         WHERE user_id = $1::uuid`,
        input.userId,
      ),
      this.prisma.$executeRawUnsafe(
        `UPDATE agent_conversation_assignments
         SET unassigned_at = now()
         WHERE conversation_id = $1::uuid AND user_id = $2::uuid AND unassigned_at IS NULL`,
        input.conversationId,
        input.userId,
      ),
    ]);
  }

  // ---------- Reads ------------------------------------------------------

  async list(tenantId: string, projectId: string): Promise<AgentAvailability[]> {
    type Row = {
      user_id: string;
      state: AvailabilityState;
      max_concurrent: number;
      skills: string[];
      open_count: number | null;
      last_assigned_at: Date | null;
      last_heartbeat_at: Date;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT a.user_id, a.state, a.max_concurrent, a.skills,
              w.open_count, w.last_assigned_at, a.last_heartbeat_at
       FROM agent_availability a
       LEFT JOIN agent_workload w ON w.user_id = a.user_id
       WHERE a.tenant_id = $1::uuid AND a.project_id = $2::uuid
       ORDER BY a.state ASC, w.open_count ASC NULLS LAST`,
      tenantId,
      projectId,
    );
    return rows.map(toAvailability);
  }

  async get(userId: string): Promise<AgentAvailability> {
    type Row = {
      user_id: string;
      state: AvailabilityState;
      max_concurrent: number;
      skills: string[];
      open_count: number | null;
      last_assigned_at: Date | null;
      last_heartbeat_at: Date;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT a.user_id, a.state, a.max_concurrent, a.skills,
              w.open_count, w.last_assigned_at, a.last_heartbeat_at
       FROM agent_availability a
       LEFT JOIN agent_workload w ON w.user_id = a.user_id
       WHERE a.user_id = $1::uuid LIMIT 1`,
      userId,
    );
    if (!rows[0]) {
      // Synthesise a "OFFLINE / 0 capacity" row when the agent has
      // never set their availability. Lets the assigner reason about
      // them without a separate lookup.
      return {
        userId,
        state: 'OFFLINE',
        maxConcurrent: 0,
        skills: [],
        openCount: 0,
        capacityRemaining: 0,
        lastAssignedAt: null,
        lastHeartbeatAt: new Date().toISOString(),
      };
    }
    return toAvailability(rows[0]);
  }
}

// ---------- Helpers --------------------------------------------------------

function toAvailability(r: {
  user_id: string;
  state: AvailabilityState;
  max_concurrent: number;
  skills: string[];
  open_count: number | null;
  last_assigned_at: Date | null;
  last_heartbeat_at: Date;
}): AgentAvailability {
  const open = r.open_count ?? 0;
  return {
    userId: r.user_id,
    state: r.state,
    maxConcurrent: r.max_concurrent,
    skills: r.skills,
    openCount: open,
    capacityRemaining: Math.max(0, r.max_concurrent - open),
    lastAssignedAt: r.last_assigned_at?.toISOString() ?? null,
    lastHeartbeatAt: r.last_heartbeat_at.toISOString(),
  };
}
