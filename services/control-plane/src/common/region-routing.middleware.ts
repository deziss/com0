// Region-routing middleware for multi-region active-active SaaS.
//
// Every control-plane pod knows its own region via `COM0_REGION` (set in the
// Helm values overlay per region). On each request we look up the tenant's
// home region. If the request is a mutating call (POST/PUT/PATCH/DELETE) and
// the tenant is pinned to a different region we return a 308 redirect so the
// SDK/client retries against the correct regional endpoint.
//
// GET/HEAD/OPTIONS are served locally: Aurora secondaries can answer reads
// without a cross-region hop, so we let them through for latency.
//
// `X-Com0-Home-Region` is set on every response so the SDK can cache the
// correct endpoint and avoid round-trips on subsequent calls.
//
// Redis caches the tenant→region mapping for 15 seconds (short enough to
// pick up a live residency migration within one interval, cheap enough to
// not hit Postgres per request).

import { Injectable, NestMiddleware } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import type { Request, Response, NextFunction } from 'express';
import { PrismaService } from './prisma.service.js';
import type { Env } from '../config/env.js';

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const REGION_CACHE_TTL_S = 15;
// Header the SDK reads to cache the home-region endpoint.
const HOME_REGION_HEADER = 'X-Com0-Home-Region';

@Injectable()
export class RegionRoutingMiddleware implements NestMiddleware {
  private readonly currentRegion: string;
  private readonly endpointMap: Map<string, string>;
  private redis: Redis | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
  ) {
    this.currentRegion = this.config.get('COM0_REGION', { infer: true }) as string;
    this.endpointMap = this.parseEndpointMap(
      this.config.get('COM0_REGION_ENDPOINTS', { infer: true }) as string | undefined,
    );
    this.initRedis();
  }

  async use(req: Request, res: Response, next: NextFunction): Promise<void> {
    const tenantId = this.extractTenantId(req);

    if (!tenantId || this.endpointMap.size === 0) {
      // No tenant context (unauthenticated / health / metrics) or no endpoint
      // map configured — skip routing check.
      next();
      return;
    }

    const homeRegion = await this.getTenantRegion(tenantId);
    if (homeRegion) {
      res.setHeader(HOME_REGION_HEADER, homeRegion);
    }

    if (
      homeRegion &&
      homeRegion !== this.currentRegion &&
      WRITE_METHODS.has(req.method.toUpperCase())
    ) {
      const targetBase = this.endpointMap.get(homeRegion);
      if (targetBase) {
        const location = `${targetBase.replace(/\/$/, '')}${req.originalUrl}`;
        // 308 Permanent Redirect preserves method + body.
        res.setHeader('Location', location);
        res.setHeader(HOME_REGION_HEADER, homeRegion);
        res.status(308).json({
          statusCode: 308,
          message: `Tenant home region is ${homeRegion}. Retry this request at ${targetBase}.`,
          homeRegion,
          redirectUrl: location,
        });
        return;
      }
    }

    next();
  }

  // ---------- Private helpers -----------------------------------------------

  private extractTenantId(req: Request): string | null {
    // Tenant ID can arrive as a route param (:tenantId), or as an
    // X-Com0-Tenant-Id header set by Kong after resolving the sub-domain.
    const fromHeader = req.headers['x-com0-tenant-id'];
    if (typeof fromHeader === 'string' && fromHeader.trim()) return fromHeader.trim();

    const params = (req as Request & { params?: Record<string, string> }).params;
    if (params?.tenantId) return params.tenantId;

    return null;
  }

  private async getTenantRegion(tenantId: string): Promise<string | null> {
    const cacheKey = `region:tenant:${tenantId}`;

    // Try Redis cache first.
    if (this.redis) {
      try {
        const cached = await this.redis.get(cacheKey);
        if (cached !== null) return cached === '__none__' ? null : cached;
      } catch {
        // Redis unavailable — fall through to DB.
      }
    }

    // Query Postgres.
    type Row = { region: string; data_residency: string };
    const rows = await this.prisma
      .$queryRawUnsafe<Row[]>(
        `SELECT region, data_residency FROM tenants WHERE id = $1::uuid AND deleted_at IS NULL LIMIT 1`,
        tenantId,
      )
      .catch(() => [] as Row[]);

    const row = rows[0];
    if (!row) return null;

    // Only route-pin tenants that explicitly opted into data residency
    // enforcement (`data_residency = 'PINNED'` or when hipaa_enabled/pci_scope
    // enforcement is desired). Tenants on 'REPLICATED' or 'STANDARD' are fine
    // on any region — don't redirect them.
    const pinned = row.data_residency === 'PINNED';
    const region = pinned ? row.region : null;

    // Cache the result (cache '__none__' sentinel for unpinned to avoid DB hits).
    if (this.redis) {
      this.redis
        .setex(cacheKey, REGION_CACHE_TTL_S, region ?? '__none__')
        .catch(() => undefined);
    }

    return region;
  }

  private parseEndpointMap(raw: string | undefined): Map<string, string> {
    if (!raw) return new Map();
    try {
      const obj = JSON.parse(raw) as Record<string, unknown>;
      return new Map(
        Object.entries(obj)
          .filter(([, v]) => typeof v === 'string')
          .map(([k, v]) => [k, v as string]),
      );
    } catch {
      return new Map();
    }
  }

  private initRedis(): void {
    const redisUrl = process.env.REDIS_URL;
    if (!redisUrl) return;
    try {
      this.redis = new Redis(redisUrl, { lazyConnect: true, enableOfflineQueue: false });
      this.redis.connect().catch(() => {
        this.redis = null;
      });
    } catch {
      this.redis = null;
    }
  }
}
