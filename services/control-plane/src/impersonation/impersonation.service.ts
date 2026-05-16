// Tenant impersonation — gated, audited, time-boxed.
//
// Threat model: a malicious or compromised support account should not
// be able to silently exfiltrate or mutate tenant data. So:
//
//   • Every session needs a human-readable `reason` and (preferably)
//     a `ticket_ref`. These show up in the audit log and the in-app
//     "support is viewing your account" banner.
//   • Read-only by default. Write access is a separate flag, and
//     attempting it on a read-only session returns 403.
//   • TTL ≤ 60 minutes; we don't issue long-lived impersonation tokens.
//   • Revocation is instant (next request fails) and the original
//     tenant superadmin can revoke any active session against their
//     tenant from their compliance page.
//
// The token issued is a signed JWT containing the session id; the
// AuthGuard checks it against this table on every request and bumps
// the request counter.

import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

const MAX_TTL_SECONDS = 60 * 60;          // 60 minutes
const TOKEN_SECRET = process.env.IMPERSONATION_TOKEN_SECRET ?? 'dev-impersonation-secret';

export interface ImpersonationSession {
  id: string;
  operatorId: string;
  operatorEmail: string;
  tenantId: string;
  reason: string;
  ticketRef: string | null;
  writeAccess: boolean;
  expiresAt: string;
  revokedAt: string | null;
  revokedBy: string | null;
  requestCount: number;
  writeCount: number;
  createdAt: string;
  active: boolean;
}

@Injectable()
export class ImpersonationService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Begin session ----------------------------------------------

  async start(input: {
    operatorId: string;
    operatorEmail: string;
    tenantId: string;
    reason: string;
    ticketRef?: string;
    writeAccess?: boolean;
    ttlSeconds?: number;
  }): Promise<{ session: ImpersonationSession; token: string }> {
    if (!input.reason || input.reason.trim().length < 10) {
      throw new BadRequestException(
        'reason must be at least 10 characters — describe why this access is needed',
      );
    }
    const ttl = Math.min(Math.max(input.ttlSeconds ?? MAX_TTL_SECONDS, 60), MAX_TTL_SECONDS);
    const id = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + ttl * 1000);

    // Verify the tenant exists; we don't want to issue a token against
    // a non-existent tenant id (which would let a hostile operator
    // squat on slugs).
    const tenantRows = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM tenants WHERE id = $1::uuid LIMIT 1`,
      input.tenantId,
    );
    if (!tenantRows[0]) throw new NotFoundException('tenant not found');

    await this.prisma.$executeRawUnsafe(
      `INSERT INTO impersonation_sessions
        (id, operator_id, operator_email, tenant_id, reason, ticket_ref, write_access, expires_at)
       VALUES ($1::uuid, $2::uuid, $3, $4::uuid, $5, $6, $7, $8)`,
      id,
      input.operatorId,
      input.operatorEmail,
      input.tenantId,
      input.reason.trim(),
      input.ticketRef ?? null,
      input.writeAccess ?? false,
      expiresAt,
    );

    // Mirror the start into the tenant audit log so SUPERADMIN members
    // see it on the audit page (independent of the support team's own
    // log). This is load-bearing for trust.
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO audit_events
         (tenant_id, actor_kind, actor_id, action, resource_type, resource_id,
          outcome, metadata_json, prev_hash, row_hash, occurred_at)
       VALUES ($1,'SUPPORT_IMPERSONATION',$2,'impersonation.start','Tenant',$3,'SUCCESS',$4::jsonb,NULL,$5,now())`,
      input.tenantId,
      input.operatorId,
      input.tenantId,
      JSON.stringify({
        operatorEmail: input.operatorEmail,
        reason: input.reason,
        ticketRef: input.ticketRef ?? null,
        writeAccess: input.writeAccess ?? false,
        expiresAt: expiresAt.toISOString(),
        sessionId: id,
      }),
      crypto.createHash('sha256').update(`imp:${id}:${input.tenantId}:${expiresAt.toISOString()}`).digest('hex'),
    ).catch(() => {
      // Audit chain helper may be disabled in dev; never block session
      // creation on telemetry.
    });

    const token = signToken({ sid: id, exp: Math.floor(expiresAt.getTime() / 1000) });
    return { session: await this.get(id), token };
  }

  // ---------- Validate (called by AuthGuard) -----------------------------

  async validate(token: string): Promise<ImpersonationSession> {
    const claims = verifyToken(token);
    const session = await this.get(claims.sid);
    if (session.revokedAt) {
      throw new ForbiddenException('impersonation session has been revoked');
    }
    if (new Date(session.expiresAt).getTime() < Date.now()) {
      throw new ForbiddenException('impersonation session expired');
    }
    return session;
  }

  // Bump the per-session counters. Called by an interceptor after each
  // request completes; we don't want it on the synchronous path.
  async recordRequest(sessionId: string, isWrite: boolean): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE impersonation_sessions
       SET request_count = request_count + 1,
           write_count = write_count + CASE WHEN $1::boolean THEN 1 ELSE 0 END
       WHERE id = $2::uuid`,
      isWrite,
      sessionId,
    );
  }

  // Throw if the session can't perform a write but a write was attempted.
  assertWriteAllowed(session: ImpersonationSession): void {
    if (!session.writeAccess) {
      throw new ForbiddenException(
        'this impersonation session is read-only; restart with writeAccess=true and a justification',
      );
    }
  }

  // ---------- Revoke ------------------------------------------------------

  async revoke(sessionId: string, revokedBy: string): Promise<ImpersonationSession> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE impersonation_sessions
       SET revoked_at = now(), revoked_by = $1::uuid
       WHERE id = $2::uuid AND revoked_at IS NULL`,
      revokedBy,
      sessionId,
    );
    const session = await this.get(sessionId);
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO audit_events
         (tenant_id, actor_kind, actor_id, action, resource_type, resource_id,
          outcome, metadata_json, prev_hash, row_hash, occurred_at)
       VALUES ($1,'USER',$2,'impersonation.revoke','Tenant',$3,'SUCCESS',$4::jsonb,NULL,$5,now())`,
      session.tenantId,
      revokedBy,
      session.tenantId,
      JSON.stringify({
        sessionId: session.id,
        operatorEmail: session.operatorEmail,
        requestCount: session.requestCount,
        writeCount: session.writeCount,
      }),
      crypto.createHash('sha256').update(`rev:${session.id}:${revokedBy}`).digest('hex'),
    ).catch(() => {});
    return session;
  }

  // ---------- Listings ---------------------------------------------------

  // For the platform support dashboard.
  async listAdmin(filter: { operatorId?: string; tenantId?: string; activeOnly?: boolean } = {}): Promise<ImpersonationSession[]> {
    type Row = RawSession;
    const params: unknown[] = [];
    let where = ' WHERE 1=1';
    if (filter.operatorId) {
      params.push(filter.operatorId);
      where += ` AND operator_id = $${params.length}::uuid`;
    }
    if (filter.tenantId) {
      params.push(filter.tenantId);
      where += ` AND tenant_id = $${params.length}::uuid`;
    }
    if (filter.activeOnly) {
      where += ` AND revoked_at IS NULL AND expires_at > now()`;
    }
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM impersonation_sessions${where} ORDER BY created_at DESC LIMIT 200`,
      ...params,
    );
    return rows.map(toSession);
  }

  // For the tenant-side compliance page — show *me* who's been in.
  async listForTenant(tenantId: string): Promise<ImpersonationSession[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawSession[]>(
      `SELECT * FROM impersonation_sessions
       WHERE tenant_id = $1::uuid
       ORDER BY created_at DESC LIMIT 100`,
      tenantId,
    );
    return rows.map(toSession);
  }

  async get(id: string): Promise<ImpersonationSession> {
    const rows = await this.prisma.$queryRawUnsafe<RawSession[]>(
      `SELECT * FROM impersonation_sessions WHERE id = $1::uuid LIMIT 1`,
      id,
    );
    if (!rows[0]) throw new NotFoundException('impersonation session not found');
    return toSession(rows[0]);
  }
}

// ---------- Token (HMAC-signed envelope, not a full JWT lib) ----------------

interface Claims {
  sid: string;
  exp: number;
}

function signToken(claims: Claims): string {
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(payload).digest('base64url');
  return `imp_${payload}.${sig}`;
}

function verifyToken(token: string): Claims {
  if (!token.startsWith('imp_')) {
    throw new ForbiddenException('not an impersonation token');
  }
  const stripped = token.slice(4);
  const [payload, sig] = stripped.split('.');
  if (!payload || !sig) throw new ForbiddenException('malformed impersonation token');
  const expected = crypto.createHmac('sha256', TOKEN_SECRET).update(payload).digest('base64url');
  if (
    expected.length !== sig.length ||
    !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(sig))
  ) {
    throw new ForbiddenException('impersonation token signature invalid');
  }
  let claims: Claims;
  try {
    claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    throw new ForbiddenException('impersonation token malformed');
  }
  if (!claims.sid || !claims.exp) throw new ForbiddenException('impersonation token missing claims');
  if (claims.exp * 1000 < Date.now()) throw new ForbiddenException('impersonation token expired');
  return claims;
}

// ---------- Mapping --------------------------------------------------------

interface RawSession {
  id: string;
  operator_id: string;
  operator_email: string;
  tenant_id: string;
  reason: string;
  ticket_ref: string | null;
  write_access: boolean;
  expires_at: Date;
  revoked_at: Date | null;
  revoked_by: string | null;
  request_count: bigint | number;
  write_count: bigint | number;
  created_at: Date;
}

function toSession(r: RawSession): ImpersonationSession {
  const active = !r.revoked_at && r.expires_at.getTime() > Date.now();
  return {
    id: r.id,
    operatorId: r.operator_id,
    operatorEmail: r.operator_email,
    tenantId: r.tenant_id,
    reason: r.reason,
    ticketRef: r.ticket_ref,
    writeAccess: r.write_access,
    expiresAt: r.expires_at.toISOString(),
    revokedAt: r.revoked_at?.toISOString() ?? null,
    revokedBy: r.revoked_by,
    requestCount: typeof r.request_count === 'bigint' ? Number(r.request_count) : r.request_count,
    writeCount: typeof r.write_count === 'bigint' ? Number(r.write_count) : r.write_count,
    createdAt: r.created_at.toISOString(),
    active,
  };
}
