// Conversation reassignment history.
//
// Three surfaces:
//
//   • record() — the hand-off endpoint the dashboard calls when an
//     operator clicks "transfer to teammate", and the auto-assigner
//     calls when the round-robin moves a conversation. Updates the
//     conversation's current assignment + writes the audit row in
//     one transaction so the timeline never disagrees with the live
//     state.
//
//   • forConversation() — chronological hand-off log a manager opens
//     after a customer escalates "I keep getting bounced between
//     people".
//
//   • metrics() — project-level rollup. Surfaces the "we escalated
//     N% of conversations to Tier 2 last week" stat that drives
//     headcount decisions.

import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';
import { HipaaService } from '../common/hipaa.service.js';
import { JourneyTimelineService } from '../journey-timeline/journey-timeline.service.js';
import { WorkflowRunsService } from '../workflows/runs/runs.service.js';

export type AssignmentKind = 'AGENT' | 'TEAM' | 'QUEUE' | 'AI' | 'UNASSIGNED';
export type ActorKind = 'OPERATOR' | 'SYSTEM' | 'WORKFLOW' | 'AI';

export type Reason =
  | 'EOD_HANDOFF'
  | 'OUT_OF_OFFICE'
  | 'ESCALATION'
  | 'SPECIALTY_REQUIRED'
  | 'CUSTOMER_REQUEST'
  | 'AUTO_ROUND_ROBIN'
  | 'AI_LOW_CONFIDENCE'
  | 'WORKFLOW'
  | 'POLICY';

export interface Reassignment {
  id: string;
  conversationId: string;
  fromKind: AssignmentKind;
  fromId: string | null;
  toKind: AssignmentKind;
  toId: string | null;
  reason: Reason;
  notes: string | null;
  actorId: string | null;
  actorKind: ActorKind;
  occurredAt: string;
}

@Injectable()
export class ReassignmentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly hipaa: HipaaService,
    private readonly journey: JourneyTimelineService,
    private readonly workflows: WorkflowRunsService,
  ) {}

  // ---------- Append the hand-off ---------------------------------------

  async record(input: {
    tenantId: string;
    projectId: string;
    conversationId: string;
    toKind: AssignmentKind;
    toId?: string | null;
    reason: Reason;
    notes?: string;
    actorId?: string;
    actorKind?: ActorKind;
  }): Promise<Reassignment> {
    if ((input.toKind === 'AGENT' || input.toKind === 'TEAM' || input.toKind === 'AI') && !input.toId) {
      throw new BadRequestException(`toId is required when toKind is ${input.toKind}`);
    }

    // Read the current owner so the row carries both ends of the move.
    type Conv = {
      id: string;
      assigned_user_id: string | null;
      assigned_agent_id: string | null;
      assignment: string;
    };
    const convs = await this.prisma.$queryRawUnsafe<Conv[]>(
      `SELECT id, assigned_user_id,
              assigned_agent_id,
              assignment
       FROM conversations
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND project_id = $3::uuid LIMIT 1`,
      input.conversationId,
      input.tenantId,
      input.projectId,
    );
    const conv = convs[0];
    if (!conv) throw new NotFoundException('conversation not found');

    const fromKind: AssignmentKind = conv.assigned_user_id
      ? 'AGENT'
      : conv.assigned_agent_id
        ? 'AI'
        : conv.assignment === 'TEAM'
          ? 'TEAM'
          : conv.assignment === 'QUEUE'
            ? 'QUEUE'
            : 'UNASSIGNED';
    const fromId = conv.assigned_user_id ?? conv.assigned_agent_id ?? null;

    if (fromKind === input.toKind && fromId === (input.toId ?? null)) {
      throw new BadRequestException('conversation is already assigned to that target');
    }

    const id = crypto.randomUUID();
    // Both writes must run inside withSchema: conversations is HIPAA-partitioned
    // (needs search_path = tenant_<id>,public), and the reassignment audit row
    // must be atomic with the conversations UPDATE to keep the timeline consistent.
    await this.hipaa.withSchema(input.tenantId, async (tx) => {
      await tx.$executeRawUnsafe(
        `INSERT INTO conversation_reassignments
          (id, tenant_id, project_id, conversation_id, from_kind, from_id, to_kind, to_id,
           reason, notes, actor_id, actor_kind)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6::uuid, $7, $8::uuid,
                 $9, $10, $11::uuid, $12)`,
        id,
        input.tenantId,
        input.projectId,
        input.conversationId,
        fromKind,
        fromId,
        input.toKind,
        input.toId ?? null,
        input.reason,
        input.notes ?? null,
        input.actorId ?? null,
        input.actorKind ?? 'OPERATOR',
      );
      // Mirror the live assignment onto the conversation row so the
      // inbox + assigner read a single hot field.
      await tx.$executeRawUnsafe(
        `UPDATE conversations
         SET assigned_user_id = $1::uuid,
             assigned_agent_id = $2::uuid,
             assignment = $3,
             updated_at = now()
         WHERE id = $4::uuid`,
        input.toKind === 'AGENT' ? input.toId : null,
        input.toKind === 'AI' ? input.toId : null,
        input.toKind === 'AGENT'
          ? 'AGENT'
          : input.toKind === 'AI'
            ? 'AI'
            : input.toKind === 'TEAM'
              ? 'TEAM'
              : input.toKind === 'QUEUE'
                ? 'QUEUE'
                : 'UNASSIGNED',
        input.conversationId,
      );
    });

    // Mirror the hand-off onto the contact's journey timeline so the
    // unified history shows "assigned to Alice" alongside messages,
    // surveys, billing. Best-effort: timeline write must not block the
    // reassignment.
    const [contactRow] = await this.prisma.$queryRawUnsafe<
      { contactId: string | null }[]
    >(
      `SELECT contact_id AS "contactId" FROM conversations WHERE id = $1::uuid`,
      input.conversationId,
    );
    if (contactRow?.contactId) {
      await this.journey
        .record({
          tenantId: input.tenantId,
          projectId: input.projectId,
          contactId: contactRow.contactId,
          kind: 'conversation.reassigned',
          sourceType: 'ConversationReassignment',
          sourceId: id,
          payload: {
            from: { kind: fromKind, id: fromId },
            to: { kind: input.toKind, id: input.toId ?? null },
            reason: input.reason,
            actor: input.actorId ?? null,
          },
          severity: input.reason === 'ESCALATION' ? 'WARNING' : 'INFO',
        })
        .catch(() => undefined);
    }

    // Workflow fan-out — any published workflow triggering on conversation.reassigned
    // can react (e.g. notify new assignee, update SLA timer, post to Slack).
    void this.workflows
      .fireForEvent({
        tenantId: input.tenantId,
        projectId: input.projectId,
        eventKind: 'conversation.reassigned',
        payload: {
          conversationId: input.conversationId,
          fromKind,
          fromId,
          toKind: input.toKind,
          toId: input.toId ?? null,
          reason: input.reason,
          reassignmentId: id,
          actorKind: input.actorKind ?? 'OPERATOR',
        },
      })
      .catch(() => undefined);

    return this.get(input.tenantId, id);
  }

  // ---------- Reads -----------------------------------------------------

  async forConversation(tenantId: string, conversationId: string): Promise<Reassignment[]> {
    type Row = RawRow;
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM conversation_reassignments
       WHERE tenant_id = $1::uuid AND conversation_id = $2::uuid
       ORDER BY occurred_at ASC`,
      tenantId,
      conversationId,
    );
    return rows.map(toRow);
  }

  async get(tenantId: string, id: string): Promise<Reassignment> {
    type Row = RawRow;
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM conversation_reassignments
       WHERE tenant_id = $1::uuid AND id = $2::uuid LIMIT 1`,
      tenantId,
      id,
    );
    if (!rows[0]) throw new NotFoundException('reassignment not found');
    return toRow(rows[0]);
  }

  async metrics(
    tenantId: string,
    projectId: string,
    days = 7,
  ): Promise<{
    total: number;
    byReason: { reason: Reason; count: number }[];
    avgHandoffsPerConversation: number;
    bouncedConversations: number;       // ≥ 3 hand-offs
  }> {
    type RR = { reason: Reason; count: bigint };
    const reasonRows = await this.prisma.$queryRawUnsafe<RR[]>(
      `SELECT reason, COUNT(*)::bigint AS count
       FROM conversation_reassignments
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid
         AND occurred_at >= now() - ($3 || ' days')::interval
       GROUP BY reason
       ORDER BY count DESC`,
      tenantId,
      projectId,
      days,
    );
    type Total = { conversations: bigint; events: bigint; bounced: bigint };
    const totalsRows = await this.prisma.$queryRawUnsafe<Total[]>(
      `WITH per_convo AS (
         SELECT conversation_id, COUNT(*)::bigint AS handoffs
         FROM conversation_reassignments
         WHERE tenant_id = $1::uuid AND project_id = $2::uuid
           AND occurred_at >= now() - ($3 || ' days')::interval
         GROUP BY conversation_id
       )
       SELECT COUNT(*)::bigint AS conversations,
              COALESCE(SUM(handoffs), 0)::bigint AS events,
              COUNT(*) FILTER (WHERE handoffs >= 3)::bigint AS bounced
       FROM per_convo`,
      tenantId,
      projectId,
      days,
    );
    const totals = totalsRows[0] ?? { conversations: 0n, events: 0n, bounced: 0n };
    return {
      total: Number(totals.events),
      byReason: reasonRows.map((r) => ({ reason: r.reason, count: Number(r.count) })),
      avgHandoffsPerConversation:
        Number(totals.conversations) > 0
          ? Number(totals.events) / Number(totals.conversations)
          : 0,
      bouncedConversations: Number(totals.bounced),
    };
  }
}

// ---------- Mapping --------------------------------------------------------

interface RawRow {
  id: string;
  conversation_id: string;
  from_kind: AssignmentKind;
  from_id: string | null;
  to_kind: AssignmentKind;
  to_id: string | null;
  reason: Reason;
  notes: string | null;
  actor_id: string | null;
  actor_kind: ActorKind;
  occurred_at: Date;
}

function toRow(r: RawRow): Reassignment {
  return {
    id: r.id,
    conversationId: r.conversation_id,
    fromKind: r.from_kind,
    fromId: r.from_id,
    toKind: r.to_kind,
    toId: r.to_id,
    reason: r.reason,
    notes: r.notes,
    actorId: r.actor_id,
    actorKind: r.actor_kind,
    occurredAt: r.occurred_at.toISOString(),
  };
}
