// Media transcoder — control-plane side.
//
// The Go transcode worker runs ffmpeg/libvips and writes results back
// to S3 + the media library. This service owns the *job queue* + the
// *spec catalog* so multiple channels (WhatsApp, MMS, RCS, push) can
// declaratively request "give me a variant of asset X that satisfies
// spec Y" without each channel implementing its own pipeline.
//
// Idempotency: (source_item_id, spec_id) is unique, so requesting the
// same transcode twice returns the existing row. The "already satisfies"
// optimization is computed at request time: if the source item already
// meets the spec, we mark the job SKIPPED_ALREADY_OK and reuse the source
// item as the derived variant.

import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type TranscodeState =
  | 'QUEUED'
  | 'RUNNING'
  | 'COMPLETED'
  | 'FAILED'
  | 'SKIPPED_ALREADY_OK';

export interface TranscodeSpec {
  id: string;
  description: string;
  targetKind: 'IMAGE' | 'VIDEO' | 'AUDIO';
  constraints: {
    max_bytes?: number;
    mime?: string;
    max_width_px?: number;
    max_height_px?: number;
    max_duration_ms?: number;
  };
}

export interface TranscodeJob {
  id: string;
  tenantId: string;
  sourceItemId: string;
  specId: string;
  state: TranscodeState;
  derivedItemId: string | null;
  errorMessage: string | null;
  durationMs: number | null;
  triggeredBy: string | null;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
}

@Injectable()
export class MediaTranscoderService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Spec catalog ------------------------------------------------

  async listSpecs(): Promise<TranscodeSpec[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawSpec[]>(
      `SELECT * FROM media_transcode_specs ORDER BY id`,
    );
    return rows.map(toSpec);
  }

  async getSpec(specId: string): Promise<TranscodeSpec | null> {
    const [row] = await this.prisma.$queryRawUnsafe<RawSpec[]>(
      `SELECT * FROM media_transcode_specs WHERE id = $1`,
      specId,
    );
    return row ? toSpec(row) : null;
  }

  // ---------- Job lifecycle ----------------------------------------------

  async enqueue(input: {
    tenantId: string;
    sourceItemId: string;
    specId: string;
    triggeredBy: string;
  }): Promise<TranscodeJob> {
    const spec = await this.getSpec(input.specId);
    if (!spec) throw new BadRequestException(`unknown spec "${input.specId}"`);

    const source = await this.fetchSourceItem(input.tenantId, input.sourceItemId);
    if (!source) throw new NotFoundException('source item not found');

    // Short-circuit: source already satisfies the spec.
    if (alreadySatisfies(source, spec)) {
      const id = crypto.randomUUID();
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO media_transcode_jobs
           (id, tenant_id, source_item_id, spec_id, state, derived_item_id, triggered_by, completed_at)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4, 'SKIPPED_ALREADY_OK', $3::uuid, $5::uuid, now())
         ON CONFLICT (source_item_id, spec_id) DO NOTHING`,
        id,
        input.tenantId,
        input.sourceItemId,
        input.specId,
        input.triggeredBy,
      );
      return (await this.find({ sourceItemId: input.sourceItemId, specId: input.specId }))!;
    }

    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO media_transcode_jobs
         (id, tenant_id, source_item_id, spec_id, triggered_by)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::uuid)
       ON CONFLICT (source_item_id, spec_id) DO NOTHING`,
      id,
      input.tenantId,
      input.sourceItemId,
      input.specId,
      input.triggeredBy,
    );
    return (await this.find({ sourceItemId: input.sourceItemId, specId: input.specId }))!;
  }

  // Worker tick. Claims one QUEUED job, returns it to the worker process
  // which downloads, transcodes, uploads, then calls `complete()` or
  // `fail()`.
  async claimNext(): Promise<TranscodeJob | null> {
    type Row = { id: string };
    const [row] = await this.prisma.$queryRawUnsafe<Row[]>(
      `UPDATE media_transcode_jobs
       SET state = 'RUNNING', started_at = now()
       WHERE id = (
         SELECT id FROM media_transcode_jobs
         WHERE state = 'QUEUED'
         ORDER BY created_at
         LIMIT 1
         FOR UPDATE SKIP LOCKED
       )
       RETURNING id`,
    );
    if (!row) return null;
    const job = await this.findById(row.id);
    return job;
  }

  async complete(input: {
    jobId: string;
    derivedItemId: string;
    durationMs: number;
  }): Promise<void> {
    const result = await this.prisma.$executeRawUnsafe(
      `UPDATE media_transcode_jobs
       SET state = 'COMPLETED',
           derived_item_id = $2::uuid,
           duration_ms = $3,
           completed_at = now()
       WHERE id = $1::uuid AND state = 'RUNNING'`,
      input.jobId,
      input.derivedItemId,
      input.durationMs,
    );
    if (result === 0) throw new NotFoundException('job not running');
  }

  async fail(input: { jobId: string; error: string }): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE media_transcode_jobs
       SET state = 'FAILED',
           error_message = $2,
           completed_at = now()
       WHERE id = $1::uuid AND state IN ('RUNNING','QUEUED')`,
      input.jobId,
      input.error.slice(0, 4000),
    );
  }

  // ---------- Read --------------------------------------------------------

  async find(input: { sourceItemId: string; specId: string }): Promise<TranscodeJob | null> {
    const [row] = await this.prisma.$queryRawUnsafe<RawJob[]>(
      `SELECT * FROM media_transcode_jobs
       WHERE source_item_id = $1::uuid AND spec_id = $2`,
      input.sourceItemId,
      input.specId,
    );
    return row ? toJob(row) : null;
  }

  async findById(id: string): Promise<TranscodeJob | null> {
    const [row] = await this.prisma.$queryRawUnsafe<RawJob[]>(
      `SELECT * FROM media_transcode_jobs WHERE id = $1::uuid`,
      id,
    );
    return row ? toJob(row) : null;
  }

  async listJobsForSource(input: {
    tenantId: string;
    sourceItemId: string;
  }): Promise<TranscodeJob[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawJob[]>(
      `SELECT * FROM media_transcode_jobs
       WHERE tenant_id = $1::uuid AND source_item_id = $2::uuid
       ORDER BY created_at DESC`,
      input.tenantId,
      input.sourceItemId,
    );
    return rows.map(toJob);
  }

  async recentJobs(input: { tenantId: string; limit?: number }): Promise<TranscodeJob[]> {
    const limit = Math.min(input.limit ?? 100, 1000);
    const rows = await this.prisma.$queryRawUnsafe<RawJob[]>(
      `SELECT * FROM media_transcode_jobs
       WHERE tenant_id = $1::uuid
       ORDER BY created_at DESC
       LIMIT $2`,
      input.tenantId,
      limit,
    );
    return rows.map(toJob);
  }

  // ---------- Internals --------------------------------------------------

  private async fetchSourceItem(
    tenantId: string,
    itemId: string,
  ): Promise<{
    bytes: number;
    mime_type: string;
    width_px: number | null;
    height_px: number | null;
    duration_ms: number | null;
  } | null> {
    type Row = {
      bytes: bigint | number;
      mime_type: string;
      width_px: number | null;
      height_px: number | null;
      duration_ms: number | null;
    };
    const [row] = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT bytes, mime_type, width_px, height_px, duration_ms
       FROM media_library_items
       WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      itemId,
      tenantId,
    );
    if (!row) return null;
    return { ...row, bytes: Number(row.bytes) };
  }
}

// ---------- Helpers --------------------------------------------------------

function alreadySatisfies(
  source: {
    bytes: number;
    mime_type: string;
    width_px: number | null;
    height_px: number | null;
    duration_ms: number | null;
  },
  spec: TranscodeSpec,
): boolean {
  const c = spec.constraints;
  if (c.max_bytes && source.bytes > c.max_bytes) return false;
  if (c.mime && source.mime_type !== c.mime) return false;
  if (c.max_width_px && (source.width_px ?? 0) > c.max_width_px) return false;
  if (c.max_height_px && (source.height_px ?? 0) > c.max_height_px) return false;
  if (c.max_duration_ms && (source.duration_ms ?? 0) > c.max_duration_ms) return false;
  return true;
}

interface RawSpec {
  id: string;
  description: string;
  target_kind: 'IMAGE' | 'VIDEO' | 'AUDIO';
  constraints: TranscodeSpec['constraints'];
  created_at: Date;
}

interface RawJob {
  id: string;
  tenant_id: string;
  source_item_id: string;
  spec_id: string;
  state: TranscodeState;
  derived_item_id: string | null;
  error_message: string | null;
  duration_ms: number | null;
  triggered_by: string | null;
  started_at: Date | null;
  completed_at: Date | null;
  created_at: Date;
}

function toSpec(r: RawSpec): TranscodeSpec {
  return {
    id: r.id,
    description: r.description,
    targetKind: r.target_kind,
    constraints: r.constraints,
  };
}

function toJob(r: RawJob): TranscodeJob {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    sourceItemId: r.source_item_id,
    specId: r.spec_id,
    state: r.state,
    derivedItemId: r.derived_item_id,
    errorMessage: r.error_message,
    durationMs: r.duration_ms,
    triggeredBy: r.triggered_by,
    startedAt: r.started_at?.toISOString() ?? null,
    completedAt: r.completed_at?.toISOString() ?? null,
    createdAt: r.created_at.toISOString(),
  };
}
