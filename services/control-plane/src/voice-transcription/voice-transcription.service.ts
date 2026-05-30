// Voice transcription pipeline.
//
// The Go voice worker handles the STT API calls (Deepgram, AssemblyAI,
// Whisper, etc.). This service owns the job queue + the persisted
// transcripts. We segment transcripts (per-word or per-utterance) so
// the dashboard player can highlight the active line as audio scrubs.
//
// Search uses Postgres tsvector — fine for the few-million-rows scale
// this lives at. At the multi-tenant-platform scale OpenSearch takes
// over (see the existing logs module's pattern); we fan out a copy of
// each transcript there via the streams module.

import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type TranscriptionProvider =
  | 'DEEPGRAM'
  | 'ASSEMBLY_AI'
  | 'WHISPER'
  | 'OPENAI_REALTIME'
  | 'AZURE_STT';

export type TranscriptionState = 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED';

export interface TranscriptionJob {
  id: string;
  tenantId: string;
  projectId: string;
  recordingId: string;
  provider: TranscriptionProvider;
  language: string | null;
  diarize: boolean;
  keywords: string[];
  state: TranscriptionState;
  costCents: number;
  fullText: string | null;
  confidence: number | null;
  sentiment: number | null;
  errorMessage: string | null;
  durationMs: number | null;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
}

export interface TranscriptSegment {
  id: string;
  jobId: string;
  speaker: string | null;
  startMs: number;
  endMs: number;
  text: string;
  confidence: number | null;
  annotations: Record<string, unknown> | null;
}

@Injectable()
export class VoiceTranscriptionService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Job lifecycle ----------------------------------------------

  async enqueue(input: {
    tenantId: string;
    projectId: string;
    recordingId: string;
    provider: TranscriptionProvider;
    language?: string;
    diarize?: boolean;
    keywords?: string[];
    triggeredBy: string;
  }): Promise<TranscriptionJob> {
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO voice_transcription_jobs
         (id, tenant_id, project_id, recording_id, provider, language,
          diarize, keywords, triggered_by)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6,
               COALESCE($7, TRUE),
               COALESCE($8::text[], ARRAY[]::TEXT[]),
               $9::uuid)
       ON CONFLICT (recording_id, provider) DO NOTHING`,
      id,
      input.tenantId,
      input.projectId,
      input.recordingId,
      input.provider,
      input.language ?? null,
      input.diarize,
      input.keywords,
      input.triggeredBy,
    );
    // We may have ON CONFLICTed — return the existing row in that case.
    const [row] = await this.prisma.$queryRawUnsafe<RawJob[]>(
      `SELECT * FROM voice_transcription_jobs
       WHERE recording_id = $1::uuid AND provider = $2`,
      input.recordingId,
      input.provider,
    );
    return toJob(row);
  }

  // Worker claim — claims one QUEUED job, returns enough state to run.
  async claimNext(): Promise<TranscriptionJob | null> {
    type Row = { id: string };
    const [row] = await this.prisma.$queryRawUnsafe<Row[]>(
      `UPDATE voice_transcription_jobs
       SET state = 'RUNNING', started_at = now()
       WHERE id = (
         SELECT id FROM voice_transcription_jobs
         WHERE state = 'QUEUED'
         ORDER BY created_at
         LIMIT 1
         FOR UPDATE SKIP LOCKED
       )
       RETURNING id`,
    );
    if (!row) return null;
    return this.findById(row.id);
  }

  async complete(input: {
    jobId: string;
    fullText: string;
    confidence: number;
    durationMs: number;
    costCents: number;
    segments: Omit<TranscriptSegment, 'id' | 'jobId'>[];
  }): Promise<void> {
    if (input.confidence < 0 || input.confidence > 1) {
      throw new BadRequestException('confidence must be 0..1');
    }
    const result = await this.prisma.$executeRawUnsafe(
      `UPDATE voice_transcription_jobs
       SET state = 'COMPLETED',
           full_text = $2,
           confidence = $3,
           duration_ms = $4,
           cost_cents = $5,
           completed_at = now()
       WHERE id = $1::uuid AND state = 'RUNNING'`,
      input.jobId,
      input.fullText,
      input.confidence,
      input.durationMs,
      input.costCents,
    );
    if (result === 0) throw new NotFoundException('job not running');
    for (const seg of input.segments) {
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO voice_transcription_segments
           (job_id, speaker, start_ms, end_ms, text, confidence, annotations)
         VALUES ($1::uuid, $2, $3, $4, $5, $6, $7::jsonb)`,
        input.jobId,
        seg.speaker,
        seg.startMs,
        seg.endMs,
        seg.text,
        seg.confidence,
        seg.annotations ? JSON.stringify(seg.annotations) : null,
      );
    }
  }

  async fail(input: { jobId: string; error: string }): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE voice_transcription_jobs
       SET state = 'FAILED',
           error_message = $2,
           completed_at = now()
       WHERE id = $1::uuid AND state IN ('RUNNING','QUEUED')`,
      input.jobId,
      input.error.slice(0, 2000),
    );
  }

  // Downstream NLU populates sentiment after transcription completes.
  async attachSentiment(input: { jobId: string; sentiment: number }): Promise<void> {
    if (input.sentiment < -1 || input.sentiment > 1) {
      throw new BadRequestException('sentiment must be -1..1');
    }
    await this.prisma.$executeRawUnsafe(
      `UPDATE voice_transcription_jobs SET sentiment = $2 WHERE id = $1::uuid`,
      input.jobId,
      input.sentiment,
    );
  }

  // ---------- Read --------------------------------------------------------

  async findById(id: string): Promise<TranscriptionJob | null> {
    const [row] = await this.prisma.$queryRawUnsafe<RawJob[]>(
      `SELECT * FROM voice_transcription_jobs WHERE id = $1::uuid`,
      id,
    );
    return row ? toJob(row) : null;
  }

  async segments(jobId: string): Promise<TranscriptSegment[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawSegment[]>(
      `SELECT * FROM voice_transcription_segments
       WHERE job_id = $1::uuid
       ORDER BY start_ms ASC`,
      jobId,
    );
    return rows.map(toSegment);
  }

  async forRecording(input: { tenantId: string; recordingId: string }): Promise<TranscriptionJob[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawJob[]>(
      `SELECT * FROM voice_transcription_jobs
       WHERE tenant_id = $1::uuid AND recording_id = $2::uuid
       ORDER BY created_at DESC`,
      input.tenantId,
      input.recordingId,
    );
    return rows.map(toJob);
  }

  // Postgres full-text search across the tenant's transcripts. Fine up to
  // a few million rows; the streams module fans transcripts into OpenSearch
  // for bigger scale.
  async search(input: {
    tenantId: string;
    query: string;
    limit?: number;
  }): Promise<{ jobId: string; snippet: string; recordingId: string; createdAt: string }[]> {
    const limit = Math.min(input.limit ?? 25, 100);
    type Row = {
      id: string;
      recording_id: string;
      snippet: string;
      created_at: Date;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id, recording_id,
              ts_headline('english', full_text, plainto_tsquery('english', $2),
                          'MaxFragments=2,MinWords=5,MaxWords=20') AS snippet,
              created_at
       FROM voice_transcription_jobs
       WHERE tenant_id = $1::uuid
         AND full_text IS NOT NULL
         AND to_tsvector('english', full_text) @@ plainto_tsquery('english', $2)
       ORDER BY created_at DESC
       LIMIT $3`,
      input.tenantId,
      input.query,
      limit,
    );
    return rows.map((r) => ({
      jobId: r.id,
      recordingId: r.recording_id,
      snippet: r.snippet,
      createdAt: r.created_at.toISOString(),
    }));
  }
}

interface RawJob {
  id: string;
  tenant_id: string;
  project_id: string;
  recording_id: string;
  provider: TranscriptionProvider;
  language: string | null;
  diarize: boolean;
  keywords: string[];
  state: TranscriptionState;
  cost_cents: number;
  full_text: string | null;
  confidence: number | null;
  sentiment: number | null;
  error_message: string | null;
  duration_ms: number | null;
  started_at: Date | null;
  completed_at: Date | null;
  created_at: Date;
}

interface RawSegment {
  id: string;
  job_id: string;
  speaker: string | null;
  start_ms: number;
  end_ms: number;
  text: string;
  confidence: number | null;
  annotations: Record<string, unknown> | null;
}

function toJob(r: RawJob): TranscriptionJob {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    projectId: r.project_id,
    recordingId: r.recording_id,
    provider: r.provider,
    language: r.language,
    diarize: r.diarize,
    keywords: r.keywords,
    state: r.state,
    costCents: r.cost_cents,
    fullText: r.full_text,
    confidence: r.confidence,
    sentiment: r.sentiment,
    errorMessage: r.error_message,
    durationMs: r.duration_ms,
    startedAt: r.started_at?.toISOString() ?? null,
    completedAt: r.completed_at?.toISOString() ?? null,
    createdAt: r.created_at.toISOString(),
  };
}

function toSegment(r: RawSegment): TranscriptSegment {
  return {
    id: r.id,
    jobId: r.job_id,
    speaker: r.speaker,
    startMs: r.start_ms,
    endMs: r.end_ms,
    text: r.text,
    confidence: r.confidence,
    annotations: r.annotations,
  };
}
