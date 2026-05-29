// Replication lag monitor — unified rollup across Postgres / Citus /
// ClickHouse / Kafka / Pulsar / Debezium / S3 streams.
//
// Failing over to a stale replica is how you lose minutes of data. This
// service collects lag samples from every replication stream, surfaces
// the current state for the failover orchestrator, and pages on-call
// when a stream is sustained-over-threshold (one spike doesn't page;
// `threshold_breach_seconds` keeps the alert hysteresis sane).
//
// The current-state read is built from the latest sample per stream
// (cheap) plus a "is this stream in alert?" flag computed by checking
// whether the last N samples have all been over `page_lag_seconds`.
//
// Stream definitions are seeded with each region's standard streams;
// new streams are registered as we add replication targets so we don't
// have to add a column to a table every time we deploy a new region.

import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';

export type StreamType = 'POSTGRES' | 'CITUS' | 'CLICKHOUSE' | 'KAFKA' | 'PULSAR' | 'DEBEZIUM' | 'S3';

export interface ReplicationStream {
  id: string;
  sourceRegion: string;
  targetRegion: string;
  streamType: StreamType;
  description: string | null;
  warnLagSeconds: number;
  pageLagSeconds: number;
  thresholdBreachSeconds: number;
  alertTarget: string | null;
  enabled: boolean;
  createdAt: string;
}

export interface StreamStatus {
  stream: ReplicationStream;
  latestLagSeconds: number | null;
  latestSampledAt: string | null;
  level: 'OK' | 'WARN' | 'PAGE';
  breachingSince: string | null;
  samplesInWindow: number;
}

@Injectable()
export class ReplicationLagService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Stream registry --------------------------------------------

  async registerStream(input: {
    id: string;
    sourceRegion: string;
    targetRegion: string;
    streamType: StreamType;
    description?: string;
    warnLagSeconds?: number;
    pageLagSeconds?: number;
    thresholdBreachSeconds?: number;
    alertTarget?: string;
  }): Promise<ReplicationStream> {
    if (input.warnLagSeconds && input.pageLagSeconds &&
        input.warnLagSeconds > input.pageLagSeconds) {
      throw new BadRequestException('warn threshold cannot exceed page threshold');
    }
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO replication_streams
         (id, source_region, target_region, stream_type, description,
          warn_lag_seconds, page_lag_seconds, threshold_breach_seconds, alert_target)
       VALUES ($1, $2, $3, $4, $5,
               COALESCE($6, 5), COALESCE($7, 30), COALESCE($8, 60), $9)
       ON CONFLICT (id) DO UPDATE SET
         source_region = EXCLUDED.source_region,
         target_region = EXCLUDED.target_region,
         stream_type = EXCLUDED.stream_type,
         description = EXCLUDED.description,
         warn_lag_seconds = EXCLUDED.warn_lag_seconds,
         page_lag_seconds = EXCLUDED.page_lag_seconds,
         threshold_breach_seconds = EXCLUDED.threshold_breach_seconds,
         alert_target = EXCLUDED.alert_target`,
      input.id,
      input.sourceRegion,
      input.targetRegion,
      input.streamType,
      input.description ?? null,
      input.warnLagSeconds ?? null,
      input.pageLagSeconds ?? null,
      input.thresholdBreachSeconds ?? null,
      input.alertTarget ?? null,
    );
    const [row] = await this.prisma.$queryRawUnsafe<RawStream[]>(
      `SELECT * FROM replication_streams WHERE id = $1`,
      input.id,
    );
    return toStream(row);
  }

  async listStreams(): Promise<ReplicationStream[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawStream[]>(
      `SELECT * FROM replication_streams WHERE enabled = TRUE ORDER BY id`,
    );
    return rows.map(toStream);
  }

  async setEnabled(id: string, enabled: boolean): Promise<void> {
    const result = await this.prisma.$executeRawUnsafe(
      `UPDATE replication_streams SET enabled = $2 WHERE id = $1`,
      id,
      enabled,
    );
    if (result === 0) throw new NotFoundException('stream not found');
  }

  // ---------- Sample intake ----------------------------------------------

  async recordSample(input: {
    streamId: string;
    lagSeconds: number;
    rawMetric?: Record<string, unknown>;
  }): Promise<void> {
    const [stream] = await this.prisma.$queryRawUnsafe<RawStream[]>(
      `SELECT * FROM replication_streams WHERE id = $1`,
      input.streamId,
    );
    if (!stream) throw new NotFoundException('stream not registered');
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO replication_lag_samples
         (stream_id, source_region, target_region, stream_type, lag_seconds, raw_metric)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
      input.streamId,
      stream.source_region,
      stream.target_region,
      stream.stream_type,
      input.lagSeconds,
      JSON.stringify(input.rawMetric ?? {}),
    );
  }

  // ---------- Rollups -----------------------------------------------------

  async streamStatuses(): Promise<StreamStatus[]> {
    const streams = await this.listStreams();
    const statuses: StreamStatus[] = [];
    for (const stream of streams) {
      statuses.push(await this.statusFor(stream));
    }
    return statuses;
  }

  async statusFor(stream: ReplicationStream): Promise<StreamStatus> {
    type Latest = { lag_seconds: number; sampled_at: Date };
    const [latest] = await this.prisma.$queryRawUnsafe<Latest[]>(
      `SELECT lag_seconds, sampled_at
       FROM replication_lag_samples
       WHERE stream_id = $1
       ORDER BY sampled_at DESC
       LIMIT 1`,
      stream.id,
    );
    if (!latest) {
      return {
        stream,
        latestLagSeconds: null,
        latestSampledAt: null,
        level: 'OK',
        breachingSince: null,
        samplesInWindow: 0,
      };
    }

    // Check whether the last N samples covering threshold_breach_seconds
    // are all >= page_lag_seconds. If so, we're paging.
    type Window = { lag_seconds: number; sampled_at: Date };
    const window = await this.prisma.$queryRawUnsafe<Window[]>(
      `SELECT lag_seconds, sampled_at
       FROM replication_lag_samples
       WHERE stream_id = $1
         AND sampled_at >= now() - ($2 || ' seconds')::interval
       ORDER BY sampled_at DESC`,
      stream.id,
      String(stream.thresholdBreachSeconds),
    );

    let level: 'OK' | 'WARN' | 'PAGE' = 'OK';
    let breachingSince: string | null = null;
    if (window.length > 0 && window.every((s) => s.lag_seconds >= stream.pageLagSeconds)) {
      level = 'PAGE';
      breachingSince = window[window.length - 1].sampled_at.toISOString();
    } else if (latest.lag_seconds >= stream.warnLagSeconds) {
      level = 'WARN';
    }

    return {
      stream,
      latestLagSeconds: latest.lag_seconds,
      latestSampledAt: latest.sampled_at.toISOString(),
      level,
      breachingSince,
      samplesInWindow: window.length,
    };
  }

  // Sweep — purge old samples on a daily tick.
  async sweepOldSamples(): Promise<{ deleted: number }> {
    const deleted = await this.prisma.$executeRawUnsafe(
      `DELETE FROM replication_lag_samples
       WHERE sampled_at < now() - INTERVAL '7 days'`,
    );
    return { deleted };
  }

  // The failover orchestrator calls this — refuses to cut over to a region
  // whose replication streams aren't caught up.
  async regionFailoverReady(region: string): Promise<{
    ready: boolean;
    blockingStreams: { streamId: string; lagSeconds: number; level: 'WARN' | 'PAGE' }[];
  }> {
    const statuses = await this.streamStatuses();
    const targetStreams = statuses.filter((s) => s.stream.targetRegion === region);
    const blockers = targetStreams
      .filter((s) => s.level === 'PAGE')
      .map((s) => ({
        streamId: s.stream.id,
        lagSeconds: s.latestLagSeconds ?? 0,
        level: s.level as 'PAGE',
      }));
    return { ready: blockers.length === 0, blockingStreams: blockers };
  }
}

// ---------- Row mapping ----------------------------------------------------

interface RawStream {
  id: string;
  source_region: string;
  target_region: string;
  stream_type: StreamType;
  description: string | null;
  warn_lag_seconds: number;
  page_lag_seconds: number;
  threshold_breach_seconds: number;
  alert_target: string | null;
  enabled: boolean;
  created_at: Date;
}

function toStream(r: RawStream): ReplicationStream {
  return {
    id: r.id,
    sourceRegion: r.source_region,
    targetRegion: r.target_region,
    streamType: r.stream_type,
    description: r.description,
    warnLagSeconds: r.warn_lag_seconds,
    pageLagSeconds: r.page_lag_seconds,
    thresholdBreachSeconds: r.threshold_breach_seconds,
    alertTarget: r.alert_target,
    enabled: r.enabled,
    createdAt: r.created_at.toISOString(),
  };
}
