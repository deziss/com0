// Browser-extension session backend.
//
// The extension can't share cookies with the dashboard reliably; we run
// it on its own session-token pool with its own scopes + lifecycle.
// Auth flow:
//
//   1. User clicks "install extension" in the dashboard → `enroll()`
//      returns a one-shot enrollment code (cleartext returned ONCE).
//   2. User pastes/scans the code into the freshly-installed extension.
//      Extension calls `pair(code, deviceHash)` and gets a session token.
//   3. Subsequent extension calls present the token; `verifyToken()` is
//      the gate that auth-guards the extension routes.
//
// Sessions auto-expire after 30 days unless the extension refreshes.
// Revocation is independent of dashboard sessions.

import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type InstallState = 'ACTIVE' | 'REVOKED' | 'EXPIRED';

export interface ExtensionInstall {
  id: string;
  tenantId: string;
  userId: string;
  browser: string;
  extensionVersion: string;
  deviceHash: string | null;
  scopes: string[];
  state: InstallState;
  pairedAt: string | null;
  sessionExpiresAt: string | null;
  lastSeenAt: string | null;
  revokedAt: string | null;
  revokedReason: string | null;
  createdAt: string;
}

export interface EnrollResult {
  install: ExtensionInstall;
  enrollmentCode: string;
  enrollmentExpiresAt: string;
}

export interface PairResult {
  install: ExtensionInstall;
  sessionToken: string;
  sessionExpiresAt: string;
}

const ENROLLMENT_TTL_MS = 10 * 60 * 1000;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

@Injectable()
export class BrowserExtensionService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Enroll / pair ----------------------------------------------

  async enroll(input: {
    tenantId: string;
    userId: string;
    browser: string;
    extensionVersion: string;
    scopes?: string[];
  }): Promise<EnrollResult> {
    if (!/^(CHROME|FIREFOX|EDGE|SAFARI)$/i.test(input.browser)) {
      throw new BadRequestException('browser must be CHROME, FIREFOX, EDGE, or SAFARI');
    }
    const id = crypto.randomUUID();
    const enrollmentCode = crypto.randomBytes(24).toString('base64url');
    const enrollmentCodeHash = crypto.createHash('sha256').update(enrollmentCode).digest('hex');
    const enrollmentExpiresAt = new Date(Date.now() + ENROLLMENT_TTL_MS);
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO browser_extension_installs
         (id, tenant_id, user_id, browser, extension_version, scopes,
          enrollment_code_hash, enrollment_expires_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5,
               COALESCE($6::text[],
                        ARRAY['conversations:read','conversations:send','contacts:read','templates:read']),
               $7, $8)`,
      id,
      input.tenantId,
      input.userId,
      input.browser.toUpperCase(),
      input.extensionVersion,
      input.scopes,
      enrollmentCodeHash,
      enrollmentExpiresAt,
    );
    return {
      install: (await this.get({ id, tenantId: input.tenantId }))!,
      enrollmentCode,
      enrollmentExpiresAt: enrollmentExpiresAt.toISOString(),
    };
  }

  async pair(input: {
    enrollmentCode: string;
    deviceHash?: string;
    userAgent?: string;
  }): Promise<PairResult> {
    const codeHash = crypto.createHash('sha256').update(input.enrollmentCode).digest('hex');
    const sessionToken = crypto.randomBytes(32).toString('base64url');
    const sessionTokenHash = crypto.createHash('sha256').update(sessionToken).digest('hex');
    const sessionExpiresAt = new Date(Date.now() + SESSION_TTL_MS);
    type Row = { id: string; tenant_id: string };
    const updated = await this.prisma.$queryRawUnsafe<Row[]>(
      `UPDATE browser_extension_installs
       SET enrollment_code_hash = NULL,
           paired_at = now(),
           session_token_hash = $2,
           session_expires_at = $3,
           device_hash = COALESCE($4, device_hash),
           last_user_agent = COALESCE($5, last_user_agent),
           last_seen_at = now()
       WHERE enrollment_code_hash = $1
         AND state = 'ACTIVE'
         AND enrollment_expires_at > now()
       RETURNING id, tenant_id`,
      codeHash,
      sessionTokenHash,
      sessionExpiresAt,
      input.deviceHash ?? null,
      input.userAgent ?? null,
    );
    if (updated.length === 0) {
      throw new UnauthorizedException('invalid or expired enrollment code');
    }
    const install = (await this.get({ id: updated[0].id, tenantId: updated[0].tenant_id }))!;
    return {
      install,
      sessionToken,
      sessionExpiresAt: sessionExpiresAt.toISOString(),
    };
  }

  // ---------- Session ----------------------------------------------------

  async verifyToken(input: { sessionToken: string }): Promise<{
    installId: string;
    tenantId: string;
    userId: string;
    scopes: string[];
  }> {
    if (!input.sessionToken) throw new UnauthorizedException('no session token');
    const hash = crypto.createHash('sha256').update(input.sessionToken).digest('hex');
    type Row = {
      id: string;
      tenant_id: string;
      user_id: string;
      scopes: string[];
      session_expires_at: Date;
    };
    const [row] = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id, tenant_id, user_id, scopes, session_expires_at
       FROM browser_extension_installs
       WHERE session_token_hash = $1 AND state = 'ACTIVE'`,
      hash,
    );
    if (!row) throw new UnauthorizedException('invalid session token');
    if (row.session_expires_at.getTime() < Date.now()) {
      await this.prisma.$executeRawUnsafe(
        `UPDATE browser_extension_installs SET state = 'EXPIRED' WHERE id = $1::uuid`,
        row.id,
      );
      throw new UnauthorizedException('session expired');
    }
    // Update last_seen_at in the background — best-effort.
    await this.prisma
      .$executeRawUnsafe(
        `UPDATE browser_extension_installs SET last_seen_at = now() WHERE id = $1::uuid`,
        row.id,
      )
      .catch(() => undefined);
    return {
      installId: row.id,
      tenantId: row.tenant_id,
      userId: row.user_id,
      scopes: row.scopes,
    };
  }

  // Sliding-window refresh — extension calls this near session expiry.
  async refresh(input: { installId: string }): Promise<{ sessionToken: string; sessionExpiresAt: string }> {
    const newToken = crypto.randomBytes(32).toString('base64url');
    const newHash = crypto.createHash('sha256').update(newToken).digest('hex');
    const newExpiresAt = new Date(Date.now() + SESSION_TTL_MS);
    const result = await this.prisma.$executeRawUnsafe(
      `UPDATE browser_extension_installs
       SET session_token_hash = $2,
           session_expires_at = $3,
           last_seen_at = now()
       WHERE id = $1::uuid AND state = 'ACTIVE'`,
      input.installId,
      newHash,
      newExpiresAt,
    );
    if (result === 0) throw new NotFoundException('install not active');
    return { sessionToken: newToken, sessionExpiresAt: newExpiresAt.toISOString() };
  }

  async revoke(input: { installId: string; tenantId: string; reason: string }): Promise<void> {
    const result = await this.prisma.$executeRawUnsafe(
      `UPDATE browser_extension_installs
       SET state = 'REVOKED',
           revoked_at = now(),
           revoked_reason = $3,
           session_token_hash = NULL,
           enrollment_code_hash = NULL
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND state <> 'REVOKED'`,
      input.installId,
      input.tenantId,
      input.reason.slice(0, 500),
    );
    if (result === 0) throw new ConflictException('install not active or already revoked');
  }

  // ---------- Actions log ------------------------------------------------

  async recordAction(input: {
    installId: string;
    action: string;
    resourceType?: string;
    resourceId?: string;
    host?: string;
    metadata?: Record<string, unknown>;
  }): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO browser_extension_actions
         (install_id, action, resource_type, resource_id, host, metadata)
       VALUES ($1::uuid, $2, $3, $4::uuid, $5, $6::jsonb)`,
      input.installId,
      input.action,
      input.resourceType ?? null,
      input.resourceId ?? null,
      input.host ?? null,
      input.metadata ? JSON.stringify(input.metadata) : null,
    );
  }

  async listActions(input: { installId: string; limit?: number }): Promise<{
    id: string;
    action: string;
    resourceType: string | null;
    resourceId: string | null;
    host: string | null;
    metadata: Record<string, unknown> | null;
    occurredAt: string;
  }[]> {
    const limit = Math.min(input.limit ?? 100, 500);
    type Row = {
      id: string;
      action: string;
      resource_type: string | null;
      resource_id: string | null;
      host: string | null;
      metadata: Record<string, unknown> | null;
      occurred_at: Date;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id, action, resource_type, resource_id, host, metadata, occurred_at
       FROM browser_extension_actions
       WHERE install_id = $1::uuid
       ORDER BY occurred_at DESC
       LIMIT $2`,
      input.installId,
      limit,
    );
    return rows.map((r) => ({
      id: r.id,
      action: r.action,
      resourceType: r.resource_type,
      resourceId: r.resource_id,
      host: r.host,
      metadata: r.metadata,
      occurredAt: r.occurred_at.toISOString(),
    }));
  }

  // ---------- Read --------------------------------------------------------

  async get(input: { id: string; tenantId: string }): Promise<ExtensionInstall | null> {
    const [row] = await this.prisma.$queryRawUnsafe<RawInstall[]>(
      `SELECT * FROM browser_extension_installs
       WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      input.id,
      input.tenantId,
    );
    return row ? toInstall(row) : null;
  }

  async listForUser(input: { tenantId: string; userId: string }): Promise<ExtensionInstall[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawInstall[]>(
      `SELECT * FROM browser_extension_installs
       WHERE tenant_id = $1::uuid AND user_id = $2::uuid
       ORDER BY created_at DESC`,
      input.tenantId,
      input.userId,
    );
    return rows.map(toInstall);
  }

  async sweepExpired(): Promise<{ expired: number }> {
    const expired = await this.prisma.$executeRawUnsafe(
      `UPDATE browser_extension_installs
       SET state = 'EXPIRED'
       WHERE state = 'ACTIVE'
         AND session_expires_at IS NOT NULL
         AND session_expires_at < now()`,
    );
    return { expired };
  }
}

interface RawInstall {
  id: string;
  tenant_id: string;
  user_id: string;
  browser: string;
  extension_version: string;
  device_hash: string | null;
  scopes: string[];
  state: InstallState;
  paired_at: Date | null;
  session_expires_at: Date | null;
  last_seen_at: Date | null;
  revoked_at: Date | null;
  revoked_reason: string | null;
  created_at: Date;
}

function toInstall(r: RawInstall): ExtensionInstall {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    userId: r.user_id,
    browser: r.browser,
    extensionVersion: r.extension_version,
    deviceHash: r.device_hash,
    scopes: r.scopes,
    state: r.state,
    pairedAt: r.paired_at?.toISOString() ?? null,
    sessionExpiresAt: r.session_expires_at?.toISOString() ?? null,
    lastSeenAt: r.last_seen_at?.toISOString() ?? null,
    revokedAt: r.revoked_at?.toISOString() ?? null,
    revokedReason: r.revoked_reason,
    createdAt: r.created_at.toISOString(),
  };
}
