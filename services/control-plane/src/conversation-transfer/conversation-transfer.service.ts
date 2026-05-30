// Conversation transfers between agents, queues, and the AI runtime.
//
// Mid-conversation handoffs are the norm: AI → human when confidence
// drops, human → queue when "I'm stepping out", queue → specialist
// agent when "this is a billing question". We track the full chain so
// support leads can see how often a single thread bounces and tune
// routing.
//
// Lifecycle:
//   1. Source calls `initiate()` — conversation enters a transfer-pending
//      state, the receiver's inbox sees a new row.
//   2. Receiver calls `accept()` (or `reject()` with a reason). On
//      accept, the conversation's owner pointer flips; on reject, the
//      chain returns to source with a rejection note.
//   3. Pending transfers expire after a configurable window (default
//      5 minutes) so a dropped agent doesn't keep a thread frozen.

import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';

export type SourceKind = 'AGENT' | 'AI' | 'QUEUE' | 'SYSTEM';
export type TargetKind = 'AGENT' | 'AI' | 'QUEUE';
export type TransferState = 'PENDING' | 'ACCEPTED' | 'REJECTED' | 'EXPIRED';

export interface ConversationTransfer {
  id: string;
  tenantId: string;
  projectId: string;
  conversationId: string;
  sourceKind: SourceKind;
  sourceId: string | null;
  targetKind: TargetKind;
  targetId: string | null;
  reason: string;
  handoffNote: string | null;
  state: TransferState;
  acceptedInMs: number | null;
  rejectionReason: string | null;
  actionedBy: string | null;
  initiatedBy: string | null;
  issuedAt: string;
  completedAt: string | null;
}

const EXPIRY_SECONDS = 5 * 60;
const MAX_HANDOFF_NOTE = 2000;

@Injectable()
export class ConversationTransferService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Lifecycle ---------------------------------------------------

  async initiate(input: {
    tenantId: string;
    projectId: string;
    conversationId: string;
    sourceKind: SourceKind;
    sourceId?: string;
    targetKind: TargetKind;
    targetId?: string;
    reason: string;
    handoffNote?: string;
    initiatedBy: string;
  }): Promise<ConversationTransfer> {
    if (input.handoffNote && input.handoffNote.length > MAX_HANDOFF_NOTE) {
      throw new BadRequestException(`handoff_note cap is ${MAX_HANDOFF_NOTE} chars`);
    }
    if (input.targetKind === 'AGENT' && !input.targetId) {
      // Targeting a specific agent without an id is invalid; we allow
      // unrouted AGENT transfers but only when paired with a queue.
      throw new BadRequestException('AGENT target requires a target_id');
    }

    // Reject if there's already a PENDING transfer for this conversation
    // — the source has to wait for the prior one to resolve.
    const [pending] = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM conversation_transfers
       WHERE conversation_id = $1::uuid AND state = 'PENDING'
       LIMIT 1`,
      input.conversationId,
    );
    if (pending) {
      throw new ConflictException('a transfer is already pending for this conversation');
    }

    type Row = { id: string };
    const [inserted] = await this.prisma.$queryRawUnsafe<Row[]>(
      `INSERT INTO conversation_transfers
         (tenant_id, project_id, conversation_id, source_kind, source_id,
          target_kind, target_id, reason, handoff_note, initiated_by)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::uuid,
               $6, $7::uuid, $8, $9, $10::uuid)
       RETURNING id`,
      input.tenantId,
      input.projectId,
      input.conversationId,
      input.sourceKind,
      input.sourceId ?? null,
      input.targetKind,
      input.targetId ?? null,
      input.reason,
      input.handoffNote ?? null,
      input.initiatedBy,
    );
    return (await this.get(inserted.id))!;
  }

  async accept(input: {
    transferId: string;
    actionedBy: string;
  }): Promise<ConversationTransfer> {
    const [row] = await this.prisma.$queryRawUnsafe<RawTransfer[]>(
      `UPDATE conversation_transfers
       SET state = 'ACCEPTED',
           actioned_by = $2::uuid,
           accepted_in_ms = EXTRACT(EPOCH FROM (now() - issued_at)) * 1000,
           completed_at = now()
       WHERE id = $1::uuid AND state = 'PENDING'
       RETURNING *`,
      input.transferId,
      input.actionedBy,
    );
    if (!row) throw new ConflictException('transfer not pending or not found');
    return toTransfer(row);
  }

  async reject(input: {
    transferId: string;
    actionedBy: string;
    reason: string;
  }): Promise<ConversationTransfer> {
    const [row] = await this.prisma.$queryRawUnsafe<RawTransfer[]>(
      `UPDATE conversation_transfers
       SET state = 'REJECTED',
           actioned_by = $2::uuid,
           rejection_reason = $3,
           completed_at = now()
       WHERE id = $1::uuid AND state = 'PENDING'
       RETURNING *`,
      input.transferId,
      input.actionedBy,
      input.reason.slice(0, 500),
    );
    if (!row) throw new ConflictException('transfer not pending or not found');
    return toTransfer(row);
  }

  // Sweep — fires on a timer to expire stale PENDING rows.
  async sweepExpired(): Promise<{ expired: number }> {
    const expired = await this.prisma.$executeRawUnsafe(
      `UPDATE conversation_transfers
       SET state = 'EXPIRED', completed_at = now()
       WHERE state = 'PENDING'
         AND issued_at < now() - ($1 || ' seconds')::interval`,
      String(EXPIRY_SECONDS),
    );
    return { expired };
  }

  // ---------- Read --------------------------------------------------------

  async get(transferId: string): Promise<ConversationTransfer | null> {
    const [row] = await this.prisma.$queryRawUnsafe<RawTransfer[]>(
      `SELECT * FROM conversation_transfers WHERE id = $1::uuid`,
      transferId,
    );
    return row ? toTransfer(row) : null;
  }

  async chainFor(conversationId: string): Promise<ConversationTransfer[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawTransfer[]>(
      `SELECT * FROM conversation_transfers
       WHERE conversation_id = $1::uuid
       ORDER BY issued_at ASC`,
      conversationId,
    );
    return rows.map(toTransfer);
  }

  // Inbox surface — what's currently waiting for me / my queues to grab.
  async pendingForTarget(input: {
    tenantId: string;
    targetKind: TargetKind;
    targetId: string;
  }): Promise<ConversationTransfer[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawTransfer[]>(
      `SELECT * FROM conversation_transfers
       WHERE tenant_id = $1::uuid
         AND state = 'PENDING'
         AND target_kind = $2
         AND target_id = $3::uuid
       ORDER BY issued_at ASC
       LIMIT 100`,
      input.tenantId,
      input.targetKind,
      input.targetId,
    );
    return rows.map(toTransfer);
  }

  async reasonBreakdown(tenantId: string, days = 30): Promise<{ reason: string; count: number }[]> {
    type Row = { reason: string; count: bigint };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT reason, COUNT(*)::bigint AS count
       FROM conversation_transfers
       WHERE tenant_id = $1::uuid
         AND issued_at >= now() - ($2 || ' days')::interval
       GROUP BY reason
       ORDER BY COUNT(*) DESC`,
      tenantId,
      String(days),
    );
    return rows.map((r) => ({ reason: r.reason, count: Number(r.count) }));
  }

  // "How long do transfers sit before being accepted?" — the on-call
  // queue's SLA chart.
  async acceptanceLatency(tenantId: string, days = 30): Promise<{
    sampleCount: number;
    p50Ms: number | null;
    p95Ms: number | null;
    avgMs: number | null;
  }> {
    type Row = { p50: number | null; p95: number | null; avg: number | null; count: bigint };
    const [row] = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT
         PERCENTILE_CONT(0.5)  WITHIN GROUP (ORDER BY accepted_in_ms) AS p50,
         PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY accepted_in_ms) AS p95,
         AVG(accepted_in_ms) AS avg,
         COUNT(*)::bigint AS count
       FROM conversation_transfers
       WHERE tenant_id = $1::uuid
         AND state = 'ACCEPTED'
         AND issued_at >= now() - ($2 || ' days')::interval`,
      tenantId,
      String(days),
    );
    return {
      sampleCount: Number(row?.count ?? 0),
      p50Ms: row?.p50 === null ? null : Number(row?.p50),
      p95Ms: row?.p95 === null ? null : Number(row?.p95),
      avgMs: row?.avg === null ? null : Number(row?.avg),
    };
  }
}

interface RawTransfer {
  id: string;
  tenant_id: string;
  project_id: string;
  conversation_id: string;
  source_kind: SourceKind;
  source_id: string | null;
  target_kind: TargetKind;
  target_id: string | null;
  reason: string;
  handoff_note: string | null;
  state: TransferState;
  accepted_in_ms: number | null;
  rejection_reason: string | null;
  actioned_by: string | null;
  initiated_by: string | null;
  issued_at: Date;
  completed_at: Date | null;
}

function toTransfer(r: RawTransfer): ConversationTransfer {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    projectId: r.project_id,
    conversationId: r.conversation_id,
    sourceKind: r.source_kind,
    sourceId: r.source_id,
    targetKind: r.target_kind,
    targetId: r.target_id,
    reason: r.reason,
    handoffNote: r.handoff_note,
    state: r.state,
    acceptedInMs: r.accepted_in_ms,
    rejectionReason: r.rejection_reason,
    actionedBy: r.actioned_by,
    initiatedBy: r.initiated_by,
    issuedAt: r.issued_at.toISOString(),
    completedAt: r.completed_at?.toISOString() ?? null,
  };
}

// Surface unused tokens to keep tree-shaking quiet.
void NotFoundException;
