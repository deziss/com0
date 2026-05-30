// API request/response recordings.
//
// Customer says "we got a weird response yesterday" — we need the bytes
// to debug. This service captures a *sampled* stream of API calls with
// the request + sanitized response body, retained for a short TTL.
//
// Sampling defaults to 1% (`sample_rate_bps = 100`). Errors are captured
// at 100% regardless when `capture_all_errors` is true — most diagnostic
// value sits in failed calls anyway.
//
// We never store the API key secret half. We redact body keys that look
// like secrets (configurable per tenant). The retention worker drops
// recordings past their TTL, so storage stays bounded.

import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';

export interface ApiRecording {
  id: string;
  tenantId: string;
  projectId: string | null;
  apiKeyPrefix: string | null;
  method: string;
  path: string;
  queryString: string | null;
  requestHeaders: Record<string, string>;
  requestBody: string | null;
  responseStatus: number;
  responseHeaders: Record<string, string>;
  responseBody: string | null;
  durationMs: number;
  clientIp: string | null;
  requestId: string | null;
  traceId: string | null;
  outcome: 'OK' | 'CLIENT_ERROR' | 'ERROR';
  capturedAt: string;
}

export interface RecordingConfig {
  tenantId: string;
  sampleRateBps: number;
  captureAllErrors: boolean;
  retentionHours: number;
  redactBodyKeys: string[];
}

const HEADER_ALLOWLIST = new Set([
  'user-agent',
  'idempotency-key',
  'content-type',
  'content-length',
  'x-com0-version',
  'x-com0-request-id',
  'x-com0-trace-id',
  'accept',
  'origin',
]);

const MAX_BODY_BYTES = 32 * 1024;

@Injectable()
export class ApiRecordingsService {
  // Per-tenant config cached for a minute so the gateway hot path
  // doesn't hit Postgres on every request.
  private readonly configCache = new Map<string, { config: RecordingConfig; expiresAt: number }>();

  constructor(private readonly prisma: PrismaService) {}

  // ---------- Config ------------------------------------------------------

  async getConfig(tenantId: string): Promise<RecordingConfig> {
    const cached = this.configCache.get(tenantId);
    if (cached && cached.expiresAt > Date.now()) return cached.config;
    type Row = {
      tenant_id: string;
      sample_rate_bps: number;
      capture_all_errors: boolean;
      retention_hours: number;
      redact_body_keys: string[];
    };
    const [row] = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM api_recording_config WHERE tenant_id = $1::uuid`,
      tenantId,
    );
    const config: RecordingConfig = row
      ? {
          tenantId: row.tenant_id,
          sampleRateBps: row.sample_rate_bps,
          captureAllErrors: row.capture_all_errors,
          retentionHours: row.retention_hours,
          redactBodyKeys: row.redact_body_keys,
        }
      : {
          tenantId,
          sampleRateBps: 100,
          captureAllErrors: true,
          retentionHours: 24,
          redactBodyKeys: ['password', 'secret', 'token', 'authorization', 'api_key', 'client_secret'],
        };
    this.configCache.set(tenantId, { config, expiresAt: Date.now() + 60_000 });
    return config;
  }

  async updateConfig(input: {
    tenantId: string;
    sampleRateBps?: number;
    captureAllErrors?: boolean;
    retentionHours?: number;
    redactBodyKeys?: string[];
  }): Promise<RecordingConfig> {
    if (input.sampleRateBps !== undefined && (input.sampleRateBps < 0 || input.sampleRateBps > 10_000)) {
      throw new BadRequestException('sampleRateBps must be 0..10000');
    }
    if (input.retentionHours !== undefined && (input.retentionHours < 1 || input.retentionHours > 168)) {
      throw new BadRequestException('retentionHours must be 1..168');
    }
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO api_recording_config
         (tenant_id, sample_rate_bps, capture_all_errors, retention_hours, redact_body_keys)
       VALUES ($1::uuid,
               COALESCE($2, 100),
               COALESCE($3, TRUE),
               COALESCE($4, 24),
               COALESCE($5::text[], ARRAY['password','secret','token','authorization','api_key','client_secret']))
       ON CONFLICT (tenant_id) DO UPDATE SET
         sample_rate_bps   = COALESCE(EXCLUDED.sample_rate_bps,   api_recording_config.sample_rate_bps),
         capture_all_errors = COALESCE(EXCLUDED.capture_all_errors, api_recording_config.capture_all_errors),
         retention_hours   = COALESCE(EXCLUDED.retention_hours,   api_recording_config.retention_hours),
         redact_body_keys  = COALESCE(EXCLUDED.redact_body_keys,  api_recording_config.redact_body_keys),
         updated_at = now()`,
      input.tenantId,
      input.sampleRateBps,
      input.captureAllErrors,
      input.retentionHours,
      input.redactBodyKeys,
    );
    this.configCache.delete(input.tenantId);
    return this.getConfig(input.tenantId);
  }

  // ---------- Capture hot path -------------------------------------------

  // The gateway interceptor calls this after the request completes.
  // Returns whether we actually persisted (sampled in) — useful for
  // metrics.
  async capture(input: {
    tenantId: string;
    projectId?: string;
    apiKeyPrefix?: string;
    method: string;
    path: string;
    queryString?: string;
    requestHeaders: Record<string, string | string[] | undefined>;
    requestBody?: string;
    responseStatus: number;
    responseHeaders: Record<string, string | string[] | undefined>;
    responseBody?: string;
    durationMs: number;
    clientIp?: string;
    requestId?: string;
    traceId?: string;
  }): Promise<{ persisted: boolean }> {
    const config = await this.getConfig(input.tenantId);
    const outcome: ApiRecording['outcome'] =
      input.responseStatus >= 500
        ? 'ERROR'
        : input.responseStatus >= 400
          ? 'CLIENT_ERROR'
          : 'OK';
    const shouldCapture =
      (config.captureAllErrors && outcome !== 'OK') ||
      sampleDecision(config.sampleRateBps, input.requestId ?? Math.random().toString(36));
    if (!shouldCapture) return { persisted: false };

    await this.prisma.$executeRawUnsafe(
      `INSERT INTO api_recordings
         (tenant_id, project_id, api_key_prefix, method, path, query_string,
          request_headers, request_body, response_status, response_headers,
          response_body, duration_ms, client_ip, request_id, trace_id, outcome)
       VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6,
               $7::jsonb, $8, $9, $10::jsonb,
               $11, $12, $13::inet, $14, $15, $16)`,
      input.tenantId,
      input.projectId ?? null,
      input.apiKeyPrefix ?? null,
      input.method,
      input.path,
      input.queryString ?? null,
      JSON.stringify(filterHeaders(input.requestHeaders)),
      truncate(redactBody(input.requestBody, config.redactBodyKeys)),
      input.responseStatus,
      JSON.stringify(filterHeaders(input.responseHeaders)),
      truncate(redactBody(input.responseBody, config.redactBodyKeys)),
      input.durationMs,
      input.clientIp ? maskIp(input.clientIp) : null,
      input.requestId ?? null,
      input.traceId ?? null,
      outcome,
    );
    return { persisted: true };
  }

  // ---------- Read --------------------------------------------------------

  async list(input: {
    tenantId: string;
    limit?: number;
    onlyErrors?: boolean;
    pathPrefix?: string;
  }): Promise<ApiRecording[]> {
    const limit = Math.min(input.limit ?? 100, 1000);
    const params: unknown[] = [input.tenantId, limit];
    const clauses: string[] = [];
    if (input.onlyErrors) clauses.push(`AND outcome <> 'OK'`);
    if (input.pathPrefix) {
      params.push(`${input.pathPrefix}%`);
      clauses.push(`AND path LIKE $${params.length}`);
    }
    const rows = await this.prisma.$queryRawUnsafe<RawRec[]>(
      `SELECT * FROM api_recordings
       WHERE tenant_id = $1::uuid ${clauses.join(' ')}
       ORDER BY captured_at DESC
       LIMIT $2`,
      ...params,
    );
    return rows.map(toRecording);
  }

  async get(input: { tenantId: string; id: string }): Promise<ApiRecording | null> {
    const [row] = await this.prisma.$queryRawUnsafe<RawRec[]>(
      `SELECT * FROM api_recordings
       WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      input.id,
      input.tenantId,
    );
    return row ? toRecording(row) : null;
  }

  async findByRequestId(input: { tenantId: string; requestId: string }): Promise<ApiRecording | null> {
    const [row] = await this.prisma.$queryRawUnsafe<RawRec[]>(
      `SELECT * FROM api_recordings
       WHERE tenant_id = $1::uuid AND request_id = $2
       ORDER BY captured_at DESC
       LIMIT 1`,
      input.tenantId,
      input.requestId,
    );
    return row ? toRecording(row) : null;
  }

  // Retention sweep. Wired to the scheduler — runs hourly. Each tenant's
  // recordings are dropped past the tenant-specific TTL.
  async sweepExpired(): Promise<{ deleted: number }> {
    const deleted = await this.prisma.$executeRawUnsafe(
      `DELETE FROM api_recordings r
       USING api_recording_config c
       WHERE r.tenant_id = c.tenant_id
         AND r.captured_at < now() - (c.retention_hours || ' hours')::interval`,
    );
    // Also drop recordings for tenants with no config row, using the
    // default 24h TTL.
    const defaultDrop = await this.prisma.$executeRawUnsafe(
      `DELETE FROM api_recordings r
       WHERE NOT EXISTS (SELECT 1 FROM api_recording_config c WHERE c.tenant_id = r.tenant_id)
         AND r.captured_at < now() - INTERVAL '24 hours'`,
    );
    return { deleted: deleted + defaultDrop };
  }
}

// ---------- Helpers --------------------------------------------------------

function sampleDecision(rateBps: number, key: string): boolean {
  if (rateBps <= 0) return false;
  if (rateBps >= 10_000) return true;
  // Deterministic bucket so the same idempotency-key (request id) ends
  // up in the same sampling cohort across replicas.
  let hash = 0;
  for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  return hash % 10_000 < rateBps;
}

function filterHeaders(headers: Record<string, string | string[] | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const lk = k.toLowerCase();
    if (!HEADER_ALLOWLIST.has(lk)) continue;
    if (Array.isArray(v)) out[lk] = v.join(', ');
    else if (v !== undefined) out[lk] = v;
  }
  return out;
}

function redactBody(body: string | undefined, redactKeys: string[]): string | null {
  if (!body) return null;
  // Try parse-as-JSON path first; fall back to regex redaction on flat
  // form-encoded bodies.
  try {
    const obj = JSON.parse(body);
    redactObject(obj, redactKeys);
    return JSON.stringify(obj);
  } catch {
    let out = body;
    for (const k of redactKeys) {
      const re = new RegExp(`(${k}\\s*[=:]\\s*)([^&\\n]+)`, 'gi');
      out = out.replace(re, `$1***`);
    }
    return out;
  }
}

function redactObject(value: unknown, redactKeys: string[]): void {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const v of value) redactObject(v, redactKeys);
    return;
  }
  const obj = value as Record<string, unknown>;
  for (const [k, v] of Object.entries(obj)) {
    if (redactKeys.some((rk) => k.toLowerCase().includes(rk))) {
      obj[k] = '***';
    } else if (v && typeof v === 'object') {
      redactObject(v, redactKeys);
    }
  }
}

function truncate(body: string | null): string | null {
  if (!body) return null;
  if (Buffer.byteLength(body, 'utf8') <= MAX_BODY_BYTES) return body;
  return body.slice(0, MAX_BODY_BYTES) + ' …[truncated]';
}

function maskIp(ip: string): string {
  // Mask last octet for IPv4 (/24). For IPv6 just take the first 64
  // bits. Postgres `inet` enforces a valid address; we keep the same
  // string, just less precise.
  if (ip.includes('.')) {
    const parts = ip.split('.');
    if (parts.length === 4) return `${parts[0]}.${parts[1]}.${parts[2]}.0`;
  }
  if (ip.includes(':')) {
    const segs = ip.split(':');
    return segs.slice(0, 4).join(':') + '::';
  }
  return ip;
}

interface RawRec {
  id: string;
  tenant_id: string;
  project_id: string | null;
  api_key_prefix: string | null;
  method: string;
  path: string;
  query_string: string | null;
  request_headers: Record<string, string>;
  request_body: string | null;
  response_status: number;
  response_headers: Record<string, string>;
  response_body: string | null;
  duration_ms: number;
  client_ip: string | null;
  request_id: string | null;
  trace_id: string | null;
  outcome: 'OK' | 'CLIENT_ERROR' | 'ERROR';
  captured_at: Date;
}

function toRecording(r: RawRec): ApiRecording {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    projectId: r.project_id,
    apiKeyPrefix: r.api_key_prefix,
    method: r.method,
    path: r.path,
    queryString: r.query_string,
    requestHeaders: r.request_headers,
    requestBody: r.request_body,
    responseStatus: r.response_status,
    responseHeaders: r.response_headers,
    responseBody: r.response_body,
    durationMs: r.duration_ms,
    clientIp: r.client_ip,
    requestId: r.request_id,
    traceId: r.trace_id,
    outcome: r.outcome,
    capturedAt: r.captured_at.toISOString(),
  };
}

void NotFoundException;
