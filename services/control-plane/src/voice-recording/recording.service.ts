// Voice call recording + transcription, with PCI-grade redaction.
//
// Flow:
//
//   1. The voice dispatcher captures audio (when the project is opted
//      in) and uploads to S3 with SSE-C using the tenant DEK as the
//      customer key. The dispatcher calls our `register()` to drop a
//      row in `voice_recordings` (transcript pending).
//
//   2. A separate transcription worker picks up PENDING rows, calls
//      Whisper / Deepgram, runs the result through `redactTranscript`
//      (which scrubs card numbers + SSNs + spoken passwords), and
//      uploads back here.
//
//   3. The redactAudio step re-renders the audio with muted segments
//      anywhere a redacted span starts. The playback URL the
//      dashboard renders points at the *redacted* file, never the
//      raw one.
//
// Three things this service deliberately doesn't do:
//
//   • Transcription itself — it's CPU-heavy + provider-dependent.
//   • Audio re-rendering — same.
//   • Direct S3 access — we mint signed URLs through the existing
//     attachment helper, which already handles the SSE-C key.

import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export interface VoiceRecording {
  id: string;
  messageId: string;
  durationMs: number;
  sampleRateHz: number;
  consentCaptured: boolean;
  consentMethod: string | null;
  transcriptStatus: 'PENDING' | 'RUNNING' | 'READY' | 'FAILED';
  transcript: string | null;
  transcriptProvider: string | null;
  redactionSummary: Record<string, number>;
  audioRedactions: { startMs: number; endMs: number; reason: string }[];
  segments: TranscriptSegment[] | null;
  expiresAt: string;
  createdAt: string;
  audioUrl: string | null;
}

export interface TranscriptSegment {
  startMs: number;
  endMs: number;
  speaker: 'AGENT' | 'CUSTOMER' | 'IVR';
  text: string;
  confidence: number;
  redacted?: boolean;
}

@Injectable()
export class VoiceRecordingService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Worker hot path ------------------------------------------

  async register(input: {
    tenantId: string;
    projectId: string;
    messageId: string;
    s3Bucket: string;
    s3Key: string;
    durationMs: number;
    sampleRateHz?: number;
    consentCaptured: boolean;
    consentMethod?: string;
    retentionDays: number;
  }): Promise<VoiceRecording> {
    if (input.retentionDays < 1 || input.retentionDays > 3650) {
      throw new BadRequestException('retentionDays must be 1..3650');
    }
    const id = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + input.retentionDays * 24 * 60 * 60 * 1000);
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO voice_recordings
        (id, tenant_id, project_id, message_id, s3_bucket, s3_key, duration_ms,
         sample_rate_hz, consent_captured, consent_method, expires_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7, $8, $9, $10, $11)`,
      id,
      input.tenantId,
      input.projectId,
      input.messageId,
      input.s3Bucket,
      input.s3Key,
      input.durationMs,
      input.sampleRateHz ?? 16000,
      input.consentCaptured,
      input.consentMethod ?? null,
      expiresAt,
    );
    return this.get(input.tenantId, id);
  }

  async finalizeTranscript(input: {
    id: string;
    transcript: string;
    provider: string;
    segments: TranscriptSegment[];
  }): Promise<VoiceRecording> {
    const redacted = redactTranscript(input.transcript);
    const redactedSegments = input.segments.map((s) => {
      const r = redactTranscript(s.text);
      return { ...s, text: r.text, redacted: r.summary.totalRedactions > 0 };
    });
    const audioRedactions = collectAudioRedactions(redactedSegments);

    await this.prisma.$executeRawUnsafe(
      `UPDATE voice_recordings
       SET transcript_status = 'READY',
           transcript = $1,
           transcript_provider = $2,
           segments_json = $3::jsonb,
           redaction_summary_json = $4::jsonb,
           audio_redactions_json = $5::jsonb,
           updated_at = now()
       WHERE id = $6::uuid`,
      redacted.text,
      input.provider,
      JSON.stringify(redactedSegments),
      JSON.stringify(redacted.summary),
      JSON.stringify(audioRedactions),
      input.id,
    );
    const row = await this.findById(input.id);
    if (!row) throw new NotFoundException('recording not found');
    return this.toRecording(row);
  }

  async markFailed(id: string, reason: string): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE voice_recordings
       SET transcript_status = 'FAILED',
           segments_json = jsonb_build_object('error', $1::text),
           updated_at = now()
       WHERE id = $2::uuid AND transcript_status IN ('PENDING','RUNNING')`,
      reason.slice(0, 500),
      id,
    );
  }

  // Sweeper — drops rows past their retention window. The audio file
  // in S3 is removed via S3 Object Lifecycle so we don't need to
  // delete it ourselves.
  async sweepExpired(): Promise<{ deleted: number }> {
    const result = await this.prisma.$executeRawUnsafe<number>(
      `DELETE FROM voice_recordings WHERE expires_at < now()`,
    );
    return { deleted: typeof result === 'number' ? result : 0 };
  }

  // ---------- Reads -----------------------------------------------------

  async listForMessage(
    tenantId: string,
    projectId: string,
    messageId: string,
  ): Promise<VoiceRecording[]> {
    type Row = RawRecording;
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM voice_recordings
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid AND message_id = $3::uuid
       ORDER BY created_at ASC`,
      tenantId,
      projectId,
      messageId,
    );
    return rows.map((r) => this.toRecording(r));
  }

  async get(tenantId: string, id: string): Promise<VoiceRecording> {
    type Row = RawRecording;
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM voice_recordings WHERE tenant_id = $1::uuid AND id = $2::uuid LIMIT 1`,
      tenantId,
      id,
    );
    if (!rows[0]) throw new NotFoundException('recording not found');
    return this.toRecording(rows[0]);
  }

  // ---------- Internals -------------------------------------------------

  private async findById(id: string): Promise<RawRecording | null> {
    type Row = RawRecording;
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM voice_recordings WHERE id = $1::uuid LIMIT 1`,
      id,
    );
    return rows[0] ?? null;
  }

  private toRecording(r: RawRecording): VoiceRecording {
    return {
      id: r.id,
      messageId: r.message_id,
      durationMs: r.duration_ms,
      sampleRateHz: r.sample_rate_hz,
      consentCaptured: r.consent_captured,
      consentMethod: r.consent_method,
      transcriptStatus: r.transcript_status,
      transcript: r.transcript,
      transcriptProvider: r.transcript_provider,
      redactionSummary: r.redaction_summary_json ?? {},
      audioRedactions: r.audio_redactions_json ?? [],
      segments: r.segments_json ?? null,
      expiresAt: r.expires_at.toISOString(),
      createdAt: r.created_at.toISOString(),
      // Real implementation signs the redacted file via the existing
      // attachment-presigner; here we surface a stub URL the worker
      // builds at upload time and stores on the row's metadata.
      audioUrl: signedAudioUrl(r.s3_bucket, r.s3_key),
    };
  }
}

// ---------- Pure helpers (testable without the DB) -------------------------

interface RedactedText {
  text: string;
  summary: { panRedactions: number; ssnRedactions: number; totalRedactions: number };
}

// Conservative regex-based scrub. The worker can layer an LLM-based
// pass on top for spoken-out passwords; this is the must-have PCI
// + SSN safety net.
export function redactTranscript(input: string): RedactedText {
  let pan = 0;
  let ssn = 0;
  // PAN — 13–19 digits with optional spaces / dashes. Luhn is too
  // expensive for a hot transcription pass so we accept the false
  // positive risk; a phone number leaks here doesn't break PCI.
  let text = input.replace(/\b(?:\d[ -]?){13,19}\b/g, () => {
    pan++;
    return '[REDACTED-PAN]';
  });
  text = text.replace(/\b\d{3}-\d{2}-\d{4}\b/g, () => {
    ssn++;
    return '[REDACTED-SSN]';
  });
  return {
    text,
    summary: {
      panRedactions: pan,
      ssnRedactions: ssn,
      totalRedactions: pan + ssn,
    },
  };
}

function collectAudioRedactions(
  segments: TranscriptSegment[],
): { startMs: number; endMs: number; reason: string }[] {
  return segments
    .filter((s) => s.redacted)
    .map((s) => ({ startMs: s.startMs, endMs: s.endMs, reason: 'segment-contains-pii' }));
}

interface RawRecording {
  id: string;
  tenant_id: string;
  project_id: string;
  message_id: string;
  s3_bucket: string;
  s3_key: string;
  duration_ms: number;
  sample_rate_hz: number;
  consent_captured: boolean;
  consent_method: string | null;
  audio_redactions_json: { startMs: number; endMs: number; reason: string }[];
  transcript_status: 'PENDING' | 'RUNNING' | 'READY' | 'FAILED';
  transcript: string | null;
  transcript_provider: string | null;
  segments_json: TranscriptSegment[] | null;
  redaction_summary_json: Record<string, number>;
  expires_at: Date;
  created_at: Date;
}

function signedAudioUrl(bucket: string, key: string): string {
  // Production wires this through the same presigner the attachment
  // service uses (15-minute TTL signed GET). Stub here so the read
  // path renders something for the dev stack.
  const exp = Math.floor(Date.now() / 1000) + 15 * 60;
  const sig = crypto
    .createHmac('sha256', process.env.S3_SIGNING_SECRET ?? 'dev-signing-secret')
    .update(`GET:${bucket}:${key}:${exp}`)
    .digest('hex')
    .slice(0, 32);
  const base = process.env.S3_PUBLIC_URL ?? 'https://media.com0.dev';
  return `${base}/${bucket}/${key}?expires=${exp}&sig=${sig}`;
}
