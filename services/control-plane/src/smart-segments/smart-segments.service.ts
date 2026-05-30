// Smart segments — natural-language to segment expression.
//
// Marketer types "users in Europe who haven't opened in 30 days but
// clicked last quarter", the AI plane emits a compiled expression
// (column predicates + ClickHouse subqueries), we persist both. The
// dashboard shows the compiled form so the marketer can tweak it
// rather than re-prompt.
//
// The AI compilation itself lives in the AI plane; this service is the
// store + refresh worker + materialized membership owner. Refresh is
// atomic-swap: new rows tagged with a fresh batch id are inserted,
// then the old rows are deleted in a single transaction.

import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type SegmentState = 'DRAFT' | 'ACTIVE' | 'ARCHIVED';

export interface CompiledExpression {
  columnPredicates?: Array<Record<string, unknown>>;
  clickhouseSql?: string;
  joinedTables?: string[];
  // Free-form so the compiler can evolve without DB migrations.
  [key: string]: unknown;
}

export interface SmartSegment {
  id: string;
  tenantId: string;
  projectId: string;
  name: string;
  description: string | null;
  nlPrompt: string;
  compiled: CompiledExpression;
  compilerModel: string | null;
  compilerConfidence: number | null;
  state: SegmentState;
  memberCount: number | null;
  lastRefreshedAt: string | null;
  refreshCron: string | null;
  nextRefreshAt: string | null;
  createdAt: string;
  updatedAt: string;
}

@Injectable()
export class SmartSegmentsService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- CRUD --------------------------------------------------------

  async create(input: {
    tenantId: string;
    projectId: string;
    name: string;
    description?: string;
    nlPrompt: string;
    compiled: CompiledExpression;
    compilerModel?: string;
    compilerConfidence?: number;
    refreshCron?: string;
    createdBy: string;
  }): Promise<SmartSegment> {
    if (input.compilerConfidence !== undefined &&
        (input.compilerConfidence < 0 || input.compilerConfidence > 1)) {
      throw new BadRequestException('compilerConfidence must be 0..1');
    }
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO smart_segments
         (id, tenant_id, project_id, name, description, nl_prompt, compiled,
          compiler_model, compiler_confidence, refresh_cron, created_by)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7::jsonb,
               $8, $9, $10, $11::uuid)`,
      id,
      input.tenantId,
      input.projectId,
      input.name,
      input.description ?? null,
      input.nlPrompt,
      JSON.stringify(input.compiled),
      input.compilerModel ?? null,
      input.compilerConfidence ?? null,
      input.refreshCron ?? null,
      input.createdBy,
    );
    return (await this.get({ tenantId: input.tenantId, id }))!;
  }

  async updateCompiled(input: {
    tenantId: string;
    id: string;
    compiled: CompiledExpression;
    compilerModel?: string;
    compilerConfidence?: number;
  }): Promise<SmartSegment> {
    const result = await this.prisma.$executeRawUnsafe(
      `UPDATE smart_segments
       SET compiled = $3::jsonb,
           compiler_model = COALESCE($4, compiler_model),
           compiler_confidence = COALESCE($5, compiler_confidence),
           updated_at = now()
       WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      input.id,
      input.tenantId,
      JSON.stringify(input.compiled),
      input.compilerModel,
      input.compilerConfidence,
    );
    if (result === 0) throw new NotFoundException('segment not found');
    return (await this.get({ tenantId: input.tenantId, id: input.id }))!;
  }

  async setState(input: {
    tenantId: string;
    id: string;
    state: SegmentState;
  }): Promise<SmartSegment> {
    const seg = await this.get({ tenantId: input.tenantId, id: input.id });
    if (!seg) throw new NotFoundException('segment not found');
    if (input.state === 'ACTIVE' && (seg.compilerConfidence ?? 1) < 0.5) {
      throw new ConflictException(
        'segment has compiler_confidence < 0.5 — manually review and re-set state',
      );
    }
    await this.prisma.$executeRawUnsafe(
      `UPDATE smart_segments
       SET state = $3, updated_at = now()
       WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      input.id,
      input.tenantId,
      input.state,
    );
    return (await this.get({ tenantId: input.tenantId, id: input.id }))!;
  }

  async list(input: {
    tenantId: string;
    projectId: string;
    state?: SegmentState;
  }): Promise<SmartSegment[]> {
    const params: unknown[] = [input.tenantId, input.projectId];
    let stateFilter = '';
    if (input.state) {
      params.push(input.state);
      stateFilter = `AND state = $${params.length}`;
    }
    const rows = await this.prisma.$queryRawUnsafe<RawSegment[]>(
      `SELECT * FROM smart_segments
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid ${stateFilter}
       ORDER BY updated_at DESC`,
      ...params,
    );
    return rows.map(toSegment);
  }

  async get(input: { tenantId: string; id: string }): Promise<SmartSegment | null> {
    const [row] = await this.prisma.$queryRawUnsafe<RawSegment[]>(
      `SELECT * FROM smart_segments WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      input.id,
      input.tenantId,
    );
    return row ? toSegment(row) : null;
  }

  // ---------- Membership refresh -----------------------------------------

  // The AI plane / segmentation worker calls this after it computed
  // the contact ids that match the compiled expression. We do an
  // atomic-swap: stamp the new rows with a fresh batch id, then delete
  // the previous batch's rows in the same transaction.
  async refreshMembers(input: {
    tenantId: string;
    segmentId: string;
    contactIds: string[];
  }): Promise<{ memberCount: number; batchId: string }> {
    const seg = await this.get({ tenantId: input.tenantId, id: input.segmentId });
    if (!seg) throw new NotFoundException('segment not found');
    const batchId = crypto.randomUUID();

    await this.prisma.$transaction([
      // 1. Insert new batch — ON CONFLICT bumps the batch id so a
      //    membership that persists across refreshes still gets its
      //    batch_id updated and survives the prune step.
      ...input.contactIds.map((cid) =>
        this.prisma.$executeRawUnsafe(
          `INSERT INTO smart_segment_members (segment_id, contact_id, batch_id)
           VALUES ($1::uuid, $2::uuid, $3::uuid)
           ON CONFLICT (segment_id, contact_id) DO UPDATE SET
             batch_id = EXCLUDED.batch_id,
             added_at = COALESCE(smart_segment_members.added_at, now())`,
          input.segmentId,
          cid,
          batchId,
        ),
      ),
      // 2. Prune rows from the prior batch.
      this.prisma.$executeRawUnsafe(
        `DELETE FROM smart_segment_members
         WHERE segment_id = $1::uuid AND batch_id <> $2::uuid`,
        input.segmentId,
        batchId,
      ),
      // 3. Update the cached count + refresh time.
      this.prisma.$executeRawUnsafe(
        `UPDATE smart_segments
         SET member_count = $2,
             last_refreshed_at = now(),
             updated_at = now()
         WHERE id = $1::uuid`,
        input.segmentId,
        input.contactIds.length,
      ),
    ]);

    return { memberCount: input.contactIds.length, batchId };
  }

  async members(input: {
    tenantId: string;
    segmentId: string;
    limit?: number;
  }): Promise<string[]> {
    const limit = Math.min(input.limit ?? 1000, 10_000);
    type Row = { contact_id: string };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT m.contact_id
       FROM smart_segment_members m
       JOIN smart_segments s ON m.segment_id = s.id
       WHERE s.tenant_id = $1::uuid AND s.id = $2::uuid
       ORDER BY m.added_at DESC
       LIMIT $3`,
      input.tenantId,
      input.segmentId,
      limit,
    );
    return rows.map((r) => r.contact_id);
  }

  async isMember(input: {
    tenantId: string;
    segmentId: string;
    contactId: string;
  }): Promise<boolean> {
    type Row = { count: bigint };
    const [row] = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT COUNT(*)::bigint AS count
       FROM smart_segment_members m
       JOIN smart_segments s ON m.segment_id = s.id
       WHERE s.tenant_id = $1::uuid
         AND m.segment_id = $2::uuid
         AND m.contact_id = $3::uuid`,
      input.tenantId,
      input.segmentId,
      input.contactId,
    );
    return Number(row?.count ?? 0) > 0;
  }
}

interface RawSegment {
  id: string;
  tenant_id: string;
  project_id: string;
  name: string;
  description: string | null;
  nl_prompt: string;
  compiled: CompiledExpression;
  compiler_model: string | null;
  compiler_confidence: number | null;
  state: SegmentState;
  member_count: bigint | number | null;
  last_refreshed_at: Date | null;
  refresh_cron: string | null;
  next_refresh_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

function toSegment(r: RawSegment): SmartSegment {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    projectId: r.project_id,
    name: r.name,
    description: r.description,
    nlPrompt: r.nl_prompt,
    compiled: r.compiled,
    compilerModel: r.compiler_model,
    compilerConfidence: r.compiler_confidence,
    state: r.state,
    memberCount: r.member_count === null ? null : Number(r.member_count),
    lastRefreshedAt: r.last_refreshed_at?.toISOString() ?? null,
    refreshCron: r.refresh_cron,
    nextRefreshAt: r.next_refresh_at?.toISOString() ?? null,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}
