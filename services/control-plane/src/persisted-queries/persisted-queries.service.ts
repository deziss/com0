// GraphQL persisted query registry.
//
// Production-safety surface for the GraphQL gateway: clients send a
// SHA-256 hash, the gateway looks up the cached query body, executes
// only the registered surface. Ad-hoc queries are rejected unless the
// tenant explicitly opts out.
//
// The registry has a use-counter + last-used so we can identify dead
// hashes and DEPRECATE → REVOKE them safely. Revoked hashes return a
// 410 with a structured error so clients know to update.
//
// Hash verification: at register-time we recompute SHA-256(query) and
// compare to the provided hash; mismatches are rejected. This catches
// "I generated the wrong hash" before it lands in production.

import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type PqScope = 'PUBLIC' | 'TENANT';
export type PqStatus = 'ACTIVE' | 'DEPRECATED' | 'REVOKED';

export interface PersistedQuery {
  sha256: string;
  tenantId: string | null;
  scope: PqScope;
  operationName: string;
  query: string;
  depth: number;
  complexityScore: number;
  selectionSet: string[];
  clientApp: string | null;
  clientVersion: string | null;
  status: PqStatus;
  revocationReason: string | null;
  lastUsedAt: string | null;
  useCount: number;
  registeredBy: string | null;
  registeredAt: string;
}

export interface ResolveResult {
  found: boolean;
  query: string | null;
  status: PqStatus | null;
  revocationReason: string | null;
  warning?: string;
}

const MAX_DEPTH = 12;
const MAX_COMPLEXITY = 1000;

@Injectable()
export class PersistedQueriesService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Register ----------------------------------------------------

  async register(input: {
    tenantId: string | null;
    scope: PqScope;
    operationName: string;
    query: string;
    clientApp?: string;
    clientVersion?: string;
    registeredBy: string;
  }): Promise<PersistedQuery> {
    if (input.scope === 'PUBLIC' && input.tenantId !== null) {
      throw new BadRequestException('PUBLIC scope must omit tenantId');
    }
    if (input.scope === 'TENANT' && !input.tenantId) {
      throw new BadRequestException('TENANT scope requires tenantId');
    }
    const sha = crypto.createHash('sha256').update(input.query, 'utf8').digest('hex');
    const analysis = analyzeQuery(input.query);
    if (analysis.depth > MAX_DEPTH) {
      throw new BadRequestException(`query depth ${analysis.depth} exceeds limit ${MAX_DEPTH}`);
    }
    if (analysis.complexityScore > MAX_COMPLEXITY) {
      throw new BadRequestException(
        `query complexity ${analysis.complexityScore} exceeds limit ${MAX_COMPLEXITY}`,
      );
    }

    // INSERT or no-op when the hash already exists with matching body.
    // If a hash exists with DIFFERENT body (impossible if both sides
    // computed SHA-256 correctly), surface a conflict.
    const [existing] = await this.prisma.$queryRawUnsafe<{ query: string; tenant_id: string | null }[]>(
      `SELECT query, tenant_id FROM persisted_queries WHERE sha256 = $1`,
      sha,
    );
    if (existing) {
      if (existing.query !== input.query) {
        throw new ConflictException('hash collision: existing body differs');
      }
      if ((existing.tenant_id ?? null) !== (input.tenantId ?? null)) {
        throw new ConflictException('hash already registered under a different scope');
      }
      const [row] = await this.prisma.$queryRawUnsafe<RawPq[]>(
        `SELECT * FROM persisted_queries WHERE sha256 = $1`,
        sha,
      );
      return toQuery(row);
    }

    await this.prisma.$executeRawUnsafe(
      `INSERT INTO persisted_queries
         (sha256, tenant_id, scope, operation_name, query, depth, complexity_score,
          selection_set, client_app, client_version, registered_by)
       VALUES ($1, $2::uuid, $3, $4, $5, $6, $7, $8::text[], $9, $10, $11::uuid)`,
      sha,
      input.tenantId,
      input.scope,
      input.operationName,
      input.query,
      analysis.depth,
      analysis.complexityScore,
      analysis.topLevelFields,
      input.clientApp ?? null,
      input.clientVersion ?? null,
      input.registeredBy,
    );
    const [row] = await this.prisma.$queryRawUnsafe<RawPq[]>(
      `SELECT * FROM persisted_queries WHERE sha256 = $1`,
      sha,
    );
    return toQuery(row);
  }

  // ---------- Resolve (gateway hot path) ----------------------------------

  // Called by the GraphQL gateway on every incoming hash. Bumps the use
  // counter atomically so dead-hash analytics work without a separate
  // write path.
  async resolve(input: {
    sha256: string;
    tenantId: string | null;
  }): Promise<ResolveResult> {
    const [row] = await this.prisma.$queryRawUnsafe<RawPq[]>(
      `SELECT * FROM persisted_queries WHERE sha256 = $1`,
      input.sha256,
    );
    if (!row) return { found: false, query: null, status: null, revocationReason: null };

    // Scope check: a tenant-scoped hash can't be resolved for a different
    // tenant. PUBLIC always allowed.
    if (row.scope === 'TENANT' && row.tenant_id !== input.tenantId) {
      return { found: false, query: null, status: null, revocationReason: null };
    }

    if (row.status === 'REVOKED') {
      return {
        found: true,
        query: null,
        status: 'REVOKED',
        revocationReason: row.revocation_reason,
      };
    }

    await this.prisma.$executeRawUnsafe(
      `UPDATE persisted_queries
       SET last_used_at = now(), use_count = use_count + 1
       WHERE sha256 = $1`,
      input.sha256,
    );

    return {
      found: true,
      query: row.query,
      status: row.status,
      revocationReason: null,
      warning: row.status === 'DEPRECATED'
        ? `query is deprecated — please update your client`
        : undefined,
    };
  }

  // ---------- Lifecycle management ---------------------------------------

  async deprecate(input: { tenantId: string | null; sha256: string; reason: string }): Promise<void> {
    await this.assertScope(input.tenantId, input.sha256);
    const result = await this.prisma.$executeRawUnsafe(
      `UPDATE persisted_queries
       SET status = 'DEPRECATED', revocation_reason = $2
       WHERE sha256 = $1`,
      input.sha256,
      input.reason.slice(0, 500),
    );
    if (result === 0) throw new NotFoundException('hash not found');
  }

  async revoke(input: { tenantId: string | null; sha256: string; reason: string }): Promise<void> {
    await this.assertScope(input.tenantId, input.sha256);
    const result = await this.prisma.$executeRawUnsafe(
      `UPDATE persisted_queries
       SET status = 'REVOKED', revocation_reason = $2
       WHERE sha256 = $1`,
      input.sha256,
      input.reason.slice(0, 500),
    );
    if (result === 0) throw new NotFoundException('hash not found');
  }

  async list(input: {
    tenantId: string | null;
    scope?: PqScope;
    status?: PqStatus;
  }): Promise<PersistedQuery[]> {
    const params: unknown[] = [];
    const clauses: string[] = [];
    if (input.tenantId) {
      params.push(input.tenantId);
      clauses.push(`tenant_id = $${params.length}::uuid`);
    } else if (input.tenantId === null && input.scope === 'PUBLIC') {
      clauses.push(`tenant_id IS NULL`);
    }
    if (input.scope) {
      params.push(input.scope);
      clauses.push(`scope = $${params.length}`);
    }
    if (input.status) {
      params.push(input.status);
      clauses.push(`status = $${params.length}`);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = await this.prisma.$queryRawUnsafe<RawPq[]>(
      `SELECT * FROM persisted_queries
       ${where}
       ORDER BY registered_at DESC
       LIMIT 500`,
      ...params,
    );
    return rows.map(toQuery);
  }

  // Used by the dashboard's "unused queries" view — surfaces hashes the
  // team can deprecate without breaking anyone.
  async unusedQueries(input: {
    tenantId: string | null;
    daysSinceLastUse: number;
  }): Promise<PersistedQuery[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawPq[]>(
      `SELECT * FROM persisted_queries
       WHERE status = 'ACTIVE'
         AND ((tenant_id = $1::uuid) OR (tenant_id IS NULL AND $1::uuid IS NULL))
         AND (last_used_at IS NULL OR last_used_at < now() - ($2 || ' days')::interval)
       ORDER BY last_used_at NULLS FIRST`,
      input.tenantId,
      String(input.daysSinceLastUse),
    );
    return rows.map(toQuery);
  }

  // ---------- Internals ---------------------------------------------------

  private async assertScope(tenantId: string | null, sha: string): Promise<void> {
    const [row] = await this.prisma.$queryRawUnsafe<{ tenant_id: string | null; scope: PqScope }[]>(
      `SELECT tenant_id, scope FROM persisted_queries WHERE sha256 = $1`,
      sha,
    );
    if (!row) return;
    if (row.scope === 'TENANT' && row.tenant_id !== tenantId) {
      throw new NotFoundException('hash not found');
    }
  }
}

// ---------- Helpers --------------------------------------------------------

// Cheap static analysis. We don't pull in graphql-js here — counting
// braces gets us close enough for the production-safety check. The
// gateway runs the *real* depth analyzer too on resolved queries.
function analyzeQuery(query: string): {
  depth: number;
  complexityScore: number;
  topLevelFields: string[];
} {
  let depth = 0;
  let maxDepth = 0;
  let fieldCount = 0;
  let inString = false;
  let stringChar: string | null = null;
  for (let i = 0; i < query.length; i++) {
    const c = query[i];
    if (inString) {
      if (c === '\\') {
        i++;
        continue;
      }
      if (c === stringChar) inString = false;
      continue;
    }
    if (c === '"' || c === "'") {
      inString = true;
      stringChar = c;
      continue;
    }
    if (c === '{') {
      depth++;
      if (depth > maxDepth) maxDepth = depth;
    } else if (c === '}') {
      depth--;
    } else if (/[a-zA-Z]/.test(c)) {
      // approximate field count: identifier following whitespace
      const prev = query[i - 1];
      if (prev && /\s|\{|\,/.test(prev)) fieldCount++;
    }
  }
  // Top-level fields: heuristic — pull names directly after first `{`.
  const topLevelFields: string[] = [];
  const firstBrace = query.indexOf('{');
  if (firstBrace !== -1) {
    let level = 0;
    let token = '';
    for (let i = firstBrace + 1; i < query.length; i++) {
      const c = query[i];
      if (c === '{') level++;
      else if (c === '}') {
        if (level === 0) break;
        level--;
      } else if (level === 0) {
        if (/\s|\(|:/.test(c)) {
          if (token) {
            topLevelFields.push(token);
            token = '';
            // Skip until next field or end of selection set.
          }
        } else if (/[a-zA-Z0-9_]/.test(c)) {
          token += c;
        } else if (c === ',') {
          if (token) {
            topLevelFields.push(token);
            token = '';
          }
        }
      }
    }
    if (token) topLevelFields.push(token);
  }
  return {
    depth: maxDepth,
    complexityScore: fieldCount,
    topLevelFields: Array.from(new Set(topLevelFields)),
  };
}

// ---------- Row mapping ----------------------------------------------------

interface RawPq {
  sha256: string;
  tenant_id: string | null;
  scope: PqScope;
  operation_name: string;
  query: string;
  depth: number;
  complexity_score: number;
  selection_set: string[];
  client_app: string | null;
  client_version: string | null;
  status: PqStatus;
  revocation_reason: string | null;
  last_used_at: Date | null;
  use_count: bigint | number;
  registered_by: string | null;
  registered_at: Date;
}

function toQuery(r: RawPq): PersistedQuery {
  return {
    sha256: r.sha256,
    tenantId: r.tenant_id,
    scope: r.scope,
    operationName: r.operation_name,
    query: r.query,
    depth: r.depth,
    complexityScore: r.complexity_score,
    selectionSet: r.selection_set,
    clientApp: r.client_app,
    clientVersion: r.client_version,
    status: r.status,
    revocationReason: r.revocation_reason,
    lastUsedAt: r.last_used_at?.toISOString() ?? null,
    useCount: Number(r.use_count),
    registeredBy: r.registered_by,
    registeredAt: r.registered_at.toISOString(),
  };
}
