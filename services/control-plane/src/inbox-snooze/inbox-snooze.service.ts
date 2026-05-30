// Inbox snoozing for conversations.
//
// "Not actionable until X" — a common ask from support agents. The
// thread leaves the active queue and reappears either at a scheduled
// time, when the customer replies, or when an external webhook fires.
//
// One ACTIVE snooze per conversation. Re-snoozing while one is active
// is a 409. The inbound-routing module reads `isSnoozed()` before
// routing inbound messages — replies on a CUSTOMER_REPLY-snoozed thread
// auto-wake it.
//
// Sweep: `wakeDue()` runs every minute, flips TIME snoozes whose
// `wake_at` has passed.

import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type WakeKind = 'TIME' | 'CUSTOMER_REPLY' | 'EXTERNAL_EVENT' | 'NEVER';
export type SnoozeState = 'ACTIVE' | 'AWOKEN' | 'CANCELLED';

export interface ConversationSnooze {
  id: string;
  tenantId: string;
  projectId: string;
  conversationId: string;
  snoozedBy: string;
  reason: string | null;
  wakeKind: WakeKind;
  wakeAt: string | null;
  wakePriorityBump: number;
  wakeAssignTo: string | null;
  wakeTargetId: string | null;
  state: SnoozeState;
  awokenAt: string | null;
  awokenReason: string | null;
  createdAt: string;
}

@Injectable()
export class InboxSnoozeService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Snooze / unsnooze ------------------------------------------

  async snooze(input: {
    tenantId: string;
    projectId: string;
    conversationId: string;
    snoozedBy: string;
    reason?: string;
    wakeKind: WakeKind;
    wakeAt?: string;
    wakePriorityBump?: number;
    wakeAssignTo?: string;
    wakeTargetId?: string;
  }): Promise<ConversationSnooze> {
    const [existing] = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM conversation_snoozes
       WHERE conversation_id = $1::uuid AND state = 'ACTIVE'`,
      input.conversationId,
    );
    if (existing) throw new ConflictException('conversation already has an active snooze');

    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO conversation_snoozes
         (id, tenant_id, project_id, conversation_id, snoozed_by, reason,
          wake_kind, wake_at, wake_priority_bump, wake_assign_to, wake_target_id)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6,
               $7, $8, COALESCE($9, 0), $10, $11::uuid)`,
      id,
      input.tenantId,
      input.projectId,
      input.conversationId,
      input.snoozedBy,
      input.reason ?? null,
      input.wakeKind,
      input.wakeAt ? new Date(input.wakeAt) : null,
      input.wakePriorityBump,
      input.wakeAssignTo ?? null,
      input.wakeTargetId ?? null,
    );
    return (await this.get(id))!;
  }

  async unsnooze(input: {
    conversationId: string;
    reason: string;
  }): Promise<ConversationSnooze | null> {
    const [row] = await this.prisma.$queryRawUnsafe<RawSnooze[]>(
      `UPDATE conversation_snoozes
       SET state = 'CANCELLED',
           awoken_at = now(),
           awoken_reason = $2
       WHERE conversation_id = $1::uuid AND state = 'ACTIVE'
       RETURNING *`,
      input.conversationId,
      input.reason.slice(0, 500),
    );
    return row ? toSnooze(row) : null;
  }

  // Inbound-routing calls this when a customer reply lands. If the
  // conversation has an ACTIVE CUSTOMER_REPLY snooze, it wakes.
  async wakeOnReply(input: { conversationId: string }): Promise<ConversationSnooze | null> {
    const [row] = await this.prisma.$queryRawUnsafe<RawSnooze[]>(
      `UPDATE conversation_snoozes
       SET state = 'AWOKEN',
           awoken_at = now(),
           awoken_reason = 'customer_reply'
       WHERE conversation_id = $1::uuid
         AND state = 'ACTIVE'
         AND wake_kind = 'CUSTOMER_REPLY'
       RETURNING *`,
      input.conversationId,
    );
    return row ? toSnooze(row) : null;
  }

  // External event hook — e.g. webhook from a downstream system saying
  // "the customer just answered the auth challenge, wake the thread".
  async wakeByExternalEvent(input: {
    conversationId: string;
    eventName: string;
  }): Promise<ConversationSnooze | null> {
    const [row] = await this.prisma.$queryRawUnsafe<RawSnooze[]>(
      `UPDATE conversation_snoozes
       SET state = 'AWOKEN',
           awoken_at = now(),
           awoken_reason = $2
       WHERE conversation_id = $1::uuid
         AND state = 'ACTIVE'
         AND wake_kind = 'EXTERNAL_EVENT'
       RETURNING *`,
      input.conversationId,
      `external_event:${input.eventName}`.slice(0, 200),
    );
    return row ? toSnooze(row) : null;
  }

  // ---------- Wake-due sweep (scheduler) ---------------------------------

  async wakeDue(): Promise<{ awoken: number }> {
    const awoken = await this.prisma.$executeRawUnsafe(
      `UPDATE conversation_snoozes
       SET state = 'AWOKEN', awoken_at = now(), awoken_reason = 'time'
       WHERE state = 'ACTIVE' AND wake_kind = 'TIME'
         AND wake_at IS NOT NULL AND wake_at <= now()`,
    );
    return { awoken };
  }

  // ---------- Read --------------------------------------------------------

  async isSnoozed(conversationId: string): Promise<{
    snoozed: boolean;
    snooze: ConversationSnooze | null;
  }> {
    const [row] = await this.prisma.$queryRawUnsafe<RawSnooze[]>(
      `SELECT * FROM conversation_snoozes
       WHERE conversation_id = $1::uuid AND state = 'ACTIVE'`,
      conversationId,
    );
    return { snoozed: !!row, snooze: row ? toSnooze(row) : null };
  }

  async history(conversationId: string): Promise<ConversationSnooze[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawSnooze[]>(
      `SELECT * FROM conversation_snoozes
       WHERE conversation_id = $1::uuid
       ORDER BY created_at DESC`,
      conversationId,
    );
    return rows.map(toSnooze);
  }

  async get(id: string): Promise<ConversationSnooze | null> {
    const [row] = await this.prisma.$queryRawUnsafe<RawSnooze[]>(
      `SELECT * FROM conversation_snoozes WHERE id = $1::uuid`,
      id,
    );
    return row ? toSnooze(row) : null;
  }

  async snoozedForAgent(input: {
    tenantId: string;
    agentId: string;
    limit?: number;
  }): Promise<ConversationSnooze[]> {
    const limit = Math.min(input.limit ?? 100, 500);
    const rows = await this.prisma.$queryRawUnsafe<RawSnooze[]>(
      `SELECT * FROM conversation_snoozes
       WHERE tenant_id = $1::uuid
         AND state = 'ACTIVE'
         AND snoozed_by = $2::uuid
       ORDER BY wake_at NULLS LAST, created_at DESC
       LIMIT $3`,
      input.tenantId,
      input.agentId,
      limit,
    );
    return rows.map(toSnooze);
  }
}

interface RawSnooze {
  id: string;
  tenant_id: string;
  project_id: string;
  conversation_id: string;
  snoozed_by: string;
  reason: string | null;
  wake_kind: WakeKind;
  wake_at: Date | null;
  wake_priority_bump: number;
  wake_assign_to: string | null;
  wake_target_id: string | null;
  state: SnoozeState;
  awoken_at: Date | null;
  awoken_reason: string | null;
  created_at: Date;
}

function toSnooze(r: RawSnooze): ConversationSnooze {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    projectId: r.project_id,
    conversationId: r.conversation_id,
    snoozedBy: r.snoozed_by,
    reason: r.reason,
    wakeKind: r.wake_kind,
    wakeAt: r.wake_at?.toISOString() ?? null,
    wakePriorityBump: r.wake_priority_bump,
    wakeAssignTo: r.wake_assign_to,
    wakeTargetId: r.wake_target_id,
    state: r.state,
    awokenAt: r.awoken_at?.toISOString() ?? null,
    awokenReason: r.awoken_reason,
    createdAt: r.created_at.toISOString(),
  };
}

void NotFoundException;
