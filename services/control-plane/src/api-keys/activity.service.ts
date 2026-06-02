// API key activity timeline.
//
// Two surfaces:
//
//   • record() — called by the gateway interceptor on every request.
//     Increments the (key, minute, ip, ua) bucket. Hot path; avoid
//     anything beyond a single INSERT … ON CONFLICT.
//
//   • timeline() / summary() — read APIs for the dashboard's "key
//     activity" panel. Hourly bucket aggregation + a top-IPs list.

import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';

export interface ActivityBucket {
  bucketAt: string;           // ISO; minute boundary
  ip: string | null;
  countryCode: string | null;
  userAgent: string | null;
  requestCount: number;
  errorCount: number;
  bytesIn: number;
  bytesOut: number;
  lastStatus: number | null;
  lastSeenAt: string;
}

export interface KeySummary {
  keyId: string;
  windowDays: number;
  totalRequests: number;
  totalErrors: number;
  errorRate: number;
  uniqueIps: number;
  topIps: { ip: string; countryCode: string | null; requestCount: number; lastSeenAt: string }[];
  hourly: { hour: string; requestCount: number; errorCount: number }[];
  lastSeenAt: string | null;
}

@Injectable()
export class ApiKeyActivityService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Hot path ---------------------------------------------------

  async record(input: {
    apiKeyId: string;
    ip: string | null;
    userAgent: string | null;
    countryCode: string | null;
    statusCode: number;
    bytesIn: number;
    bytesOut: number;
  }): Promise<void> {
    const bucket = minuteBoundary(new Date());
    const isError = input.statusCode >= 400;
    const query = `INSERT INTO apikey_activity_buckets
        (api_key_id, bucket_at, ip, country_code, user_agent, request_count, error_count,
         bytes_in, bytes_out, last_status, last_seen_at)
       VALUES ($1::uuid, $2, $3::inet, $4, $5, 1, $6, $7, $8, $9, now())
       ON CONFLICT (api_key_id, bucket_at, ip, user_agent) DO UPDATE
         SET request_count = apikey_activity_buckets.request_count + 1,
             error_count   = apikey_activity_buckets.error_count + EXCLUDED.error_count,
             bytes_in      = apikey_activity_buckets.bytes_in + EXCLUDED.bytes_in,
             bytes_out     = apikey_activity_buckets.bytes_out + EXCLUDED.bytes_out,
             last_status   = EXCLUDED.last_status,
             last_seen_at  = now()`;
    await this.prisma.$executeRawUnsafe(
      query,
      input.apiKeyId,
      bucket,
      input.ip,
      input.countryCode,
      input.userAgent ?? null,
      isError ? 1 : 0,
      input.bytesIn,
      input.bytesOut,
      input.statusCode,
    );
  }

  // ---------- Reads ------------------------------------------------------

  async timeline(
    tenantId: string,
    apiKeyId: string,
    opts: { sinceIso?: string; untilIso?: string; limit?: number } = {},
  ): Promise<ActivityBucket[]> {
    await this.assertKey(tenantId, apiKeyId);
    const since = opts.sinceIso ?? new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const until = opts.untilIso ?? new Date().toISOString();
    type Row = {
      bucket_at: Date;
      ip: string | null;
      country_code: string | null;
      user_agent: string | null;
      request_count: bigint;
      error_count: bigint;
      bytes_in: bigint;
      bytes_out: bigint;
      last_status: number | null;
      last_seen_at: Date;
    };
    const query = `SELECT bucket_at, host(ip) AS ip, country_code, user_agent,
              request_count, error_count, bytes_in, bytes_out, last_status, last_seen_at
       FROM apikey_activity_buckets
       WHERE api_key_id = $1::uuid AND bucket_at >= $2::timestamptz AND bucket_at <= $3::timestamptz
       ORDER BY bucket_at DESC
       LIMIT $4`;
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      query,
      apiKeyId,
      since,
      until,
      Math.min(Math.max(opts.limit ?? 1000, 1), 5000),
    );
    return rows.map((r) => ({
      bucketAt: r.bucket_at.toISOString(),
      ip: r.ip,
      countryCode: r.country_code,
      userAgent: r.user_agent,
      requestCount: Number(r.request_count),
      errorCount: Number(r.error_count),
      bytesIn: Number(r.bytes_in),
      bytesOut: Number(r.bytes_out),
      lastStatus: r.last_status,
      lastSeenAt: r.last_seen_at.toISOString(),
    }));
  }

  async summary(tenantId: string, apiKeyId: string, windowDays = 7): Promise<KeySummary> {
    await this.assertKey(tenantId, apiKeyId);
    const since = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000);

    type Totals = { total: bigint; errors: bigint; uniques: bigint; last_seen: Date | null };
    const queryTotals = `SELECT
         COALESCE(SUM(request_count), 0)::bigint AS total,
         COALESCE(SUM(error_count), 0)::bigint AS errors,
         COUNT(DISTINCT ip)::bigint AS uniques,
         MAX(last_seen_at) AS last_seen
       FROM apikey_activity_buckets
       WHERE api_key_id = $1::uuid AND bucket_at >= $2::timestamptz`;
    const totalsRows = await this.prisma.$queryRawUnsafe<Totals[]>(
      queryTotals,
      apiKeyId,
      since,
    );
    const totals = totalsRows[0] ?? { total: 0n, errors: 0n, uniques: 0n, last_seen: null };

    type IpRow = {
      ip: string;
      country_code: string | null;
      request_count: bigint;
      last_seen_at: Date;
    };
    const queryIp = `SELECT host(ip) AS ip, country_code,
              SUM(request_count)::bigint AS request_count,
              MAX(last_seen_at) AS last_seen_at
       FROM apikey_activity_buckets
       WHERE api_key_id = $1::uuid AND bucket_at >= $2::timestamptz AND ip IS NOT NULL
       GROUP BY ip, country_code
       ORDER BY request_count DESC
       LIMIT 10`;
    const ipRows = await this.prisma.$queryRawUnsafe<IpRow[]>(
      queryIp,
      apiKeyId,
      since,
    );

    type HourRow = { hour: Date; request_count: bigint; error_count: bigint };
    const queryHour = `SELECT date_trunc('hour', bucket_at) AS hour,
              SUM(request_count)::bigint AS request_count,
              SUM(error_count)::bigint AS error_count
       FROM apikey_activity_buckets
       WHERE api_key_id = $1::uuid AND bucket_at >= $2::timestamptz
       GROUP BY hour
       ORDER BY hour ASC`;
    const hourRows = await this.prisma.$queryRawUnsafe<HourRow[]>(
      queryHour,
      apiKeyId,
      since,
    );

    const total = Number(totals.total);
    return {
      keyId: apiKeyId,
      windowDays,
      totalRequests: total,
      totalErrors: Number(totals.errors),
      errorRate: total > 0 ? Number(totals.errors) / total : 0,
      uniqueIps: Number(totals.uniques),
      topIps: ipRows.map((r) => ({
        ip: r.ip,
        countryCode: r.country_code,
        requestCount: Number(r.request_count),
        lastSeenAt: r.last_seen_at.toISOString(),
      })),
      hourly: hourRows.map((r) => ({
        hour: r.hour.toISOString(),
        requestCount: Number(r.request_count),
        errorCount: Number(r.error_count),
      })),
      lastSeenAt: totals.last_seen?.toISOString() ?? null,
    };
  }

  private async assertKey(tenantId: string, apiKeyId: string): Promise<void> {
    const query = `SELECT id FROM api_keys WHERE id = $1::uuid AND tenant_id = $2::uuid LIMIT 1`;
    const rows = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      query,
      apiKeyId,
      tenantId,
    );
    if (rows.length === 0) throw new NotFoundException('api key not found');
  }
}

// ---------- Helpers --------------------------------------------------------

function minuteBoundary(d: Date): Date {
  const out = new Date(d);
  out.setUTCSeconds(0, 0);
  return out;
}
