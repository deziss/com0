// Per-tenant rate-limit overrides.
//
// Everyone gets their plan tier's default cap; overrides narrow or
// widen that, with optional scoping by project/channel/endpoint.
// Stored as a small, readable rule set rather than a generic
// rule-engine because the gateway hot path needs to look up "what's
// my cap for this request?" in microseconds.
//
// Resolution order (most specific wins, gateway-side):
//
//   1. Override matching (tenant, project, channel, endpoint)
//   2. Override matching (tenant, project, channel)
//   3. Override matching (tenant, project)
//   4. Override matching (tenant)
//   5. Plan default

import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export interface RateLimitOverride {
  id: string;
  tenantId: string;
  projectId: string | null;
  channel: string | null;
  endpointPattern: string | null;
  rps: number | null;
  rpm: number | null;
  burst: number | null;
  reason: string;
  expiresAt: string | null;
  enabled: boolean;
  createdBy: string;
  createdAt: string;
}

@Injectable()
export class RateLimitOverridesService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- CRUD -------------------------------------------------------

  async list(tenantId: string): Promise<RateLimitOverride[]> {
    type Row = RawOverride;
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM rate_limit_overrides
       WHERE tenant_id = $1::uuid
       ORDER BY created_at DESC`,
      tenantId,
    );
    return rows.map(toOverride);
  }

  async create(input: {
    tenantId: string;
    projectId?: string | null;
    channel?: string | null;
    endpointPattern?: string | null;
    rps?: number | null;
    rpm?: number | null;
    burst?: number | null;
    reason: string;
    expiresAt?: string | null;
    createdBy: string;
  }): Promise<RateLimitOverride> {
    if (input.rps == null && input.rpm == null) {
      throw new BadRequestException('override must set rps or rpm');
    }
    if (!input.reason || input.reason.trim().length < 6) {
      throw new BadRequestException('reason must explain why the override exists');
    }
    if (input.endpointPattern && !input.endpointPattern.startsWith('/')) {
      throw new BadRequestException('endpointPattern must start with /');
    }
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO rate_limit_overrides
        (id, tenant_id, project_id, channel, endpoint_pattern, rps, rpm, burst,
         reason, expires_at, created_by)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8, $9, $10::timestamptz, $11::uuid)`,
      id,
      input.tenantId,
      input.projectId ?? null,
      input.channel ?? null,
      input.endpointPattern ?? null,
      input.rps ?? null,
      input.rpm ?? null,
      input.burst ?? null,
      input.reason.trim(),
      input.expiresAt ?? null,
      input.createdBy,
    );
    return this.get(input.tenantId, id);
  }

  async update(
    tenantId: string,
    id: string,
    patch: Partial<{
      rps: number | null;
      rpm: number | null;
      burst: number | null;
      reason: string;
      expiresAt: string | null;
      enabled: boolean;
    }>,
  ): Promise<RateLimitOverride> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE rate_limit_overrides
       SET rps        = COALESCE($1, rps),
           rpm        = COALESCE($2, rpm),
           burst      = COALESCE($3, burst),
           reason     = COALESCE($4, reason),
           expires_at = $5,
           enabled    = COALESCE($6, enabled),
           updated_at = now()
       WHERE id = $7::uuid AND tenant_id = $8::uuid`,
      patch.rps ?? null,
      patch.rpm ?? null,
      patch.burst ?? null,
      patch.reason ?? null,
      patch.expiresAt === undefined ? null : patch.expiresAt,
      patch.enabled ?? null,
      id,
      tenantId,
    );
    return this.get(tenantId, id);
  }

  async remove(tenantId: string, id: string): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `DELETE FROM rate_limit_overrides WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      id,
      tenantId,
    );
  }

  async get(tenantId: string, id: string): Promise<RateLimitOverride> {
    const rows = await this.prisma.$queryRawUnsafe<RawOverride[]>(
      `SELECT * FROM rate_limit_overrides
       WHERE id = $1::uuid AND tenant_id = $2::uuid LIMIT 1`,
      id,
      tenantId,
    );
    if (!rows[0]) throw new NotFoundException('override not found');
    return toOverride(rows[0]);
  }

  // ---------- Gateway hot path ------------------------------------------
  //
  // Returns the most-specific *non-expired* override, or null. The
  // gateway's local cache reloads this list every 60s; misses fall
  // through to the plan default.

  async resolve(input: {
    tenantId: string;
    projectId?: string;
    channel?: string;
    endpointPath?: string;
  }): Promise<RateLimitOverride | null> {
    const all = await this.prisma.$queryRawUnsafe<RawOverride[]>(
      `SELECT * FROM rate_limit_overrides
       WHERE tenant_id = $1::uuid AND enabled = TRUE
         AND (expires_at IS NULL OR expires_at > now())`,
      input.tenantId,
    );
    const matches = all
      .map(toOverride)
      .filter((o) => {
        if (o.projectId && o.projectId !== input.projectId) return false;
        if (o.channel && o.channel !== input.channel) return false;
        if (o.endpointPattern && (!input.endpointPath || !input.endpointPath.startsWith(o.endpointPattern))) {
          return false;
        }
        return true;
      })
      // Most specific first: more non-null fields = more specific.
      .sort(
        (a, b) =>
          specificity(b) - specificity(a) || (b.createdAt || '').localeCompare(a.createdAt || ''),
      );
    return matches[0] ?? null;
  }
}

// ---------- Helpers --------------------------------------------------------

function specificity(o: RateLimitOverride): number {
  return (
    (o.projectId ? 4 : 0) +
    (o.channel ? 2 : 0) +
    (o.endpointPattern ? 1 : 0)
  );
}

interface RawOverride {
  id: string;
  tenant_id: string;
  project_id: string | null;
  channel: string | null;
  endpoint_pattern: string | null;
  rps: number | null;
  rpm: number | null;
  burst: number | null;
  reason: string;
  expires_at: Date | null;
  enabled: boolean;
  created_by: string;
  created_at: Date;
}

function toOverride(r: RawOverride): RateLimitOverride {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    projectId: r.project_id,
    channel: r.channel,
    endpointPattern: r.endpoint_pattern,
    rps: r.rps,
    rpm: r.rpm,
    burst: r.burst,
    reason: r.reason,
    expiresAt: r.expires_at?.toISOString() ?? null,
    enabled: r.enabled,
    createdBy: r.created_by,
    createdAt: r.created_at.toISOString(),
  };
}
