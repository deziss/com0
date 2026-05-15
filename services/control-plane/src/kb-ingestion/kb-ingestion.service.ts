// Knowledge base ingestion job tracking.
//
// Two surfaces:
//
//   • CRUD over jobs — schedule a one-shot, schedule a recurring
//     revisit, list job history, abort a stuck job.
//
//   • Worker hot path — claim a due job (poll-based; ingestion lives in
//     a separate Python service that holds the connector clients),
//     report per-document deltas, finalise the run.
//
// We deliberately track per-document state separately so the worker
// can answer "did this doc change since the last run?" with one
// hash compare instead of re-embedding everything every revisit. KB
// embedding is a real cost line; deltas matter.

import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type SourceKind =
  | 'NOTION'
  | 'CONFLUENCE'
  | 'DRIVE'
  | 'SLACK'
  | 'WEB'
  | 'UPLOAD'
  | 'GITHUB'
  | 'ZENDESK';

export interface IngestionJob {
  id: string;
  knowledgeBaseId: string;
  sourceKind: SourceKind;
  sourceConfig: Record<string, unknown>;
  revisitCron: string | null;
  status: 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'PARTIAL';
  docsAdded: number;
  docsChanged: number;
  docsRemoved: number;
  docsUnchanged: number;
  embeddingTokens: number;
  errorMessage: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  nextRevisitAt: string | null;
  createdAt: string;
}

export interface DocDiff {
  added: number;
  changed: number;
  removed: number;
  unchanged: number;
}

@Injectable()
export class KbIngestionService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Schedule ---------------------------------------------------

  async schedule(input: {
    tenantId: string;
    projectId: string;
    knowledgeBaseId: string;
    sourceKind: SourceKind;
    sourceConfig: Record<string, unknown>;
    revisitCron?: string;
    triggeredBy: string;
  }): Promise<IngestionJob> {
    if (!input.sourceConfig || typeof input.sourceConfig !== 'object') {
      throw new BadRequestException('sourceConfig is required');
    }
    if (input.revisitCron) {
      validateCron(input.revisitCron);
    }
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO kb_ingestion_jobs
        (id, tenant_id, project_id, knowledge_base_id, source_kind,
         source_config_json, revisit_cron, triggered_by)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5,
               $6::jsonb, $7, $8::uuid)`,
      id,
      input.tenantId,
      input.projectId,
      input.knowledgeBaseId,
      input.sourceKind,
      JSON.stringify(input.sourceConfig),
      input.revisitCron ?? null,
      input.triggeredBy,
    );
    return this.get(input.tenantId, id);
  }

  // ---------- Worker handoff --------------------------------------------

  async claimNext(): Promise<IngestionJob | null> {
    type Row = { id: string };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `WITH due AS (
         SELECT id FROM kb_ingestion_jobs
         WHERE status = 'QUEUED'
         ORDER BY created_at ASC
         FOR UPDATE SKIP LOCKED LIMIT 1
       )
       UPDATE kb_ingestion_jobs SET status = 'RUNNING', started_at = now()
       FROM due WHERE kb_ingestion_jobs.id = due.id
       RETURNING kb_ingestion_jobs.id`,
    );
    if (!rows[0]) return null;
    return this.findById(rows[0].id);
  }

  // Worker calls this periodically with deltas as it ingests pages.
  // We persist incrementally so a mid-run crash doesn't lose progress.
  async reportProgress(input: {
    id: string;
    diff: Partial<DocDiff>;
    embeddingTokensDelta?: number;
    resumeCursor?: string | null;
  }): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE kb_ingestion_jobs
       SET docs_added       = docs_added + $1,
           docs_changed     = docs_changed + $2,
           docs_removed     = docs_removed + $3,
           docs_unchanged   = docs_unchanged + $4,
           embedding_tokens = embedding_tokens + $5,
           resume_cursor    = $6
       WHERE id = $7::uuid AND status = 'RUNNING'`,
      input.diff.added ?? 0,
      input.diff.changed ?? 0,
      input.diff.removed ?? 0,
      input.diff.unchanged ?? 0,
      input.embeddingTokensDelta ?? 0,
      input.resumeCursor ?? null,
      input.id,
    );
  }

  async finalize(input: {
    id: string;
    status: 'COMPLETED' | 'FAILED' | 'PARTIAL';
    error?: string;
  }): Promise<IngestionJob> {
    type Row = { revisit_cron: string | null };
    const cur = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT revisit_cron FROM kb_ingestion_jobs WHERE id = $1::uuid LIMIT 1`,
      input.id,
    );
    const next =
      input.status === 'COMPLETED' && cur[0]?.revisit_cron
        ? nextFiringAfter(new Date(), cur[0].revisit_cron)
        : null;
    await this.prisma.$executeRawUnsafe(
      `UPDATE kb_ingestion_jobs
       SET status = $1,
           finished_at = now(),
           next_revisit_at = $2,
           error_message = $3
       WHERE id = $4::uuid`,
      input.status,
      next,
      input.error ?? null,
      input.id,
    );
    const row = await this.findById(input.id);
    if (!row) throw new NotFoundException('job not found');
    return row;
  }

  // Diff helper the worker calls per source-document. Returns
  // 'added' / 'changed' / 'unchanged' so it knows whether to embed.
  async classifyDoc(input: {
    knowledgeBaseId: string;
    sourceDocId: string;
    contentSha256: string;
    jobId: string;
  }): Promise<'added' | 'changed' | 'unchanged'> {
    type Row = { content_sha256: string };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT content_sha256 FROM kb_documents_state
       WHERE knowledge_base_id = $1::uuid AND source_doc_id = $2 LIMIT 1`,
      input.knowledgeBaseId,
      input.sourceDocId,
    );
    const verdict =
      rows.length === 0
        ? 'added'
        : rows[0].content_sha256 === input.contentSha256
          ? 'unchanged'
          : 'changed';

    await this.prisma.$executeRawUnsafe(
      `INSERT INTO kb_documents_state
        (knowledge_base_id, source_doc_id, content_sha256, last_seen_in_job_id, last_embedded_at)
       VALUES ($1::uuid, $2, $3, $4::uuid, now())
       ON CONFLICT (knowledge_base_id, source_doc_id) DO UPDATE
         SET content_sha256       = EXCLUDED.content_sha256,
             last_seen_in_job_id  = EXCLUDED.last_seen_in_job_id,
             last_embedded_at     = CASE WHEN $3 != kb_documents_state.content_sha256 THEN now()
                                         ELSE kb_documents_state.last_embedded_at END`,
      input.knowledgeBaseId,
      input.sourceDocId,
      input.contentSha256,
      input.jobId,
    );
    return verdict;
  }

  // After the worker finishes walking the source, anything in
  // `kb_documents_state` whose `last_seen_in_job_id` ≠ this run's id
  // is a removal. Called once at the end of a run.
  async resolveRemovals(input: {
    knowledgeBaseId: string;
    jobId: string;
  }): Promise<{ removed: number }> {
    const result = await this.prisma.$executeRawUnsafe<number>(
      `WITH removed AS (
         DELETE FROM kb_documents_state
         WHERE knowledge_base_id = $1::uuid AND last_seen_in_job_id <> $2::uuid
         RETURNING 1
       )
       SELECT COUNT(*) FROM removed`,
      input.knowledgeBaseId,
      input.jobId,
    );
    return { removed: typeof result === 'number' ? result : 0 };
  }

  // ---------- Reads -----------------------------------------------------

  async listForKb(
    tenantId: string,
    knowledgeBaseId: string,
    limit = 50,
  ): Promise<IngestionJob[]> {
    type Row = RawJob;
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM kb_ingestion_jobs
       WHERE tenant_id = $1::uuid AND knowledge_base_id = $2::uuid
       ORDER BY created_at DESC LIMIT $3`,
      tenantId,
      knowledgeBaseId,
      Math.min(Math.max(limit, 1), 200),
    );
    return rows.map(toJob);
  }

  async get(tenantId: string, id: string): Promise<IngestionJob> {
    type Row = RawJob;
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM kb_ingestion_jobs WHERE tenant_id = $1::uuid AND id = $2::uuid LIMIT 1`,
      tenantId,
      id,
    );
    if (!rows[0]) throw new NotFoundException('job not found');
    return toJob(rows[0]);
  }

  // ---------- Internals --------------------------------------------------

  private async findById(id: string): Promise<IngestionJob | null> {
    type Row = RawJob;
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM kb_ingestion_jobs WHERE id = $1::uuid LIMIT 1`,
      id,
    );
    return rows[0] ? toJob(rows[0]) : null;
  }
}

// ---------- Cron parsing --------------------------------------------------
//
// Reuses the same minimal parser shape as the scheduled-reports
// service. KB revisits are usually `0 4 * * 1` (Monday 4 AM UTC) /
// `0 0 1 * *` (monthly) so the small grammar covers the cases we see.

function validateCron(expr: string): void {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new BadRequestException(`cron must have 5 fields (got ${parts.length}): "${expr}"`);
  }
  const ranges: [number, number][] = [
    [0, 59],
    [0, 23],
    [1, 31],
    [1, 12],
    [0, 6],
  ];
  for (let i = 0; i < 5; i++) {
    if (!validateField(parts[i], ranges[i])) {
      throw new BadRequestException(`invalid cron field "${parts[i]}" (position ${i + 1})`);
    }
  }
}

function validateField(field: string, [lo, hi]: [number, number]): boolean {
  if (field === '*') return true;
  for (const seg of field.split(',')) {
    if (seg.includes('/')) {
      const [base, step] = seg.split('/');
      if (!/^\d+$/.test(step)) return false;
      if (Number(step) <= 0) return false;
      if (base !== '*' && !inRange(base, lo, hi)) return false;
      continue;
    }
    if (!inRange(seg, lo, hi)) return false;
  }
  return true;
}

function inRange(seg: string, lo: number, hi: number): boolean {
  if (seg.includes('-')) {
    const [a, b] = seg.split('-').map(Number);
    return Number.isFinite(a) && Number.isFinite(b) && a >= lo && b <= hi && a <= b;
  }
  if (!/^\d+$/.test(seg)) return false;
  const n = Number(seg);
  return n >= lo && n <= hi;
}

function nextFiringAfter(after: Date, expr: string): Date {
  const start = new Date(after);
  start.setUTCSeconds(0, 0);
  start.setUTCMinutes(start.getUTCMinutes() + 1);
  const max = new Date(start.getTime() + 366 * 24 * 60 * 60 * 1000);
  const cursor = new Date(start);
  const parts = expr.trim().split(/\s+/);
  while (cursor <= max) {
    if (
      matches(parts[0], cursor.getUTCMinutes()) &&
      matches(parts[1], cursor.getUTCHours()) &&
      matches(parts[2], cursor.getUTCDate()) &&
      matches(parts[3], cursor.getUTCMonth() + 1) &&
      matches(parts[4], cursor.getUTCDay())
    ) {
      return cursor;
    }
    cursor.setUTCMinutes(cursor.getUTCMinutes() + 1);
  }
  return cursor;
}

function matches(field: string, value: number): boolean {
  if (field === '*') return true;
  for (const seg of field.split(',')) {
    if (seg.includes('/')) {
      const [base, stepStr] = seg.split('/');
      const step = Number(stepStr);
      if (base === '*') {
        if (value % step === 0) return true;
      } else if (base.includes('-')) {
        const [a, b] = base.split('-').map(Number);
        if (value >= a && value <= b && (value - a) % step === 0) return true;
      } else {
        const a = Number(base);
        if (value >= a && (value - a) % step === 0) return true;
      }
      continue;
    }
    if (seg.includes('-')) {
      const [a, b] = seg.split('-').map(Number);
      if (value >= a && value <= b) return true;
      continue;
    }
    if (Number(seg) === value) return true;
  }
  return false;
}

// ---------- Mapping --------------------------------------------------------

interface RawJob {
  id: string;
  knowledge_base_id: string;
  source_kind: SourceKind;
  source_config_json: Record<string, unknown>;
  revisit_cron: string | null;
  status: IngestionJob['status'];
  docs_added: number;
  docs_changed: number;
  docs_removed: number;
  docs_unchanged: number;
  embedding_tokens: bigint | number;
  error_message: string | null;
  started_at: Date | null;
  finished_at: Date | null;
  next_revisit_at: Date | null;
  created_at: Date;
}

function toJob(r: RawJob): IngestionJob {
  return {
    id: r.id,
    knowledgeBaseId: r.knowledge_base_id,
    sourceKind: r.source_kind,
    sourceConfig: r.source_config_json,
    revisitCron: r.revisit_cron,
    status: r.status,
    docsAdded: r.docs_added,
    docsChanged: r.docs_changed,
    docsRemoved: r.docs_removed,
    docsUnchanged: r.docs_unchanged,
    embeddingTokens: Number(r.embedding_tokens),
    errorMessage: r.error_message,
    startedAt: r.started_at?.toISOString() ?? null,
    finishedAt: r.finished_at?.toISOString() ?? null,
    nextRevisitAt: r.next_revisit_at?.toISOString() ?? null,
    createdAt: r.created_at.toISOString(),
  };
}
