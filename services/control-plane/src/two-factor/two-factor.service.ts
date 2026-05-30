// Two-factor authentication enrollment.
//
// `step-up-auth` is the per-action gate; this is the enrollment
// surface — register a TOTP authenticator, a WebAuthn credential,
// or a batch of recovery codes. Verification happens here only for
// PENDING→ACTIVE transitions; subsequent challenges go through the
// step-up service.
//
// Crypto:
//   • TOTP secret: cleartext returned ONCE at enroll start. We persist
//     the SHA-256 of the secret so we can later compare without storing
//     it directly. Verification uses a tightly-scoped Redis cache that
//     the auth layer maintains; this service is the persistence layer.
//   • WebAuthn: credential blob (public key + counter) is what we keep;
//     verification is deferred to the auth module's @simplewebauthn
//     binding.
//   • Recovery codes: 10× random 8-char codes, each stored as
//     hash(secret). Used codes flip `used_at` so they're one-shot.

import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type TwoFactorKind = 'TOTP' | 'WEBAUTHN' | 'RECOVERY_CODES';
export type EnrollmentState = 'PENDING' | 'ACTIVE' | 'REVOKED';

export interface TwoFactorEnrollment {
  id: string;
  tenantId: string;
  userId: string;
  kind: TwoFactorKind;
  label: string;
  state: EnrollmentState;
  metadata: Record<string, unknown>;
  lastUsedAt: string | null;
  failedAttempts: number;
  createdAt: string;
  activatedAt: string | null;
  revokedAt: string | null;
}

export interface TotpEnrollResult {
  enrollment: TwoFactorEnrollment;
  // Returned ONCE — user scans this into their authenticator app, then
  // proves possession by calling activateTotp() with the current code.
  otpauthUrl: string;
  secret: string;
}

export interface RecoveryCodesIssued {
  enrollment: TwoFactorEnrollment;
  codes: string[];                  // returned once — never recoverable
}

const RECOVERY_CODE_COUNT = 10;

@Injectable()
export class TwoFactorService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- TOTP --------------------------------------------------------

  async startTotpEnrollment(input: {
    tenantId: string;
    userId: string;
    label: string;
    issuer?: string;
  }): Promise<TotpEnrollResult> {
    if (!input.label) throw new BadRequestException('label required');
    const secretBytes = crypto.randomBytes(20);
    const secretBase32 = base32Encode(secretBytes);
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO two_factor_enrollments
         (id, tenant_id, user_id, kind, label, credential_blob, metadata_json, state)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'TOTP', $4, $5, $6::jsonb, 'PENDING')`,
      id,
      input.tenantId,
      input.userId,
      input.label,
      crypto.createHash('sha256').update(secretBytes).digest(),
      JSON.stringify({ digits: 6, period: 30, algorithm: 'SHA1' }),
    );
    const enrollment = (await this.get({ tenantId: input.tenantId, id }))!;
    const issuer = input.issuer ?? 'Com0';
    const otpauthUrl =
      `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(input.label)}` +
      `?secret=${secretBase32}&issuer=${encodeURIComponent(issuer)}&digits=6&period=30`;
    return { enrollment, otpauthUrl, secret: secretBase32 };
  }

  // The user proves they registered the secret in their authenticator
  // app by submitting a current code. We delegate the actual TOTP math
  // to the auth module's verifier; here we just flip PENDING → ACTIVE
  // when the auth module says "yes".
  async activateTotp(input: {
    tenantId: string;
    enrollmentId: string;
    verifiedNow: boolean;
  }): Promise<TwoFactorEnrollment> {
    if (!input.verifiedNow) {
      await this.prisma.$executeRawUnsafe(
        `UPDATE two_factor_enrollments
         SET failed_attempts = failed_attempts + 1
         WHERE id = $1::uuid AND tenant_id = $2::uuid`,
        input.enrollmentId,
        input.tenantId,
      );
      throw new BadRequestException('verification failed');
    }
    const result = await this.prisma.$executeRawUnsafe(
      `UPDATE two_factor_enrollments
       SET state = 'ACTIVE', activated_at = now()
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND state = 'PENDING' AND kind = 'TOTP'`,
      input.enrollmentId,
      input.tenantId,
    );
    if (result === 0) throw new NotFoundException('enrollment not pending');
    return (await this.get({ tenantId: input.tenantId, id: input.enrollmentId }))!;
  }

  // ---------- WebAuthn ---------------------------------------------------

  // The auth module's @simplewebauthn binding verifies the registration
  // response; we persist the resulting credential blob + metadata. The
  // enrollment is ACTIVE immediately because WebAuthn registration
  // *is* the proof of possession.
  async registerWebAuthn(input: {
    tenantId: string;
    userId: string;
    label: string;
    credentialBlob: Buffer;
    metadata: Record<string, unknown>;
  }): Promise<TwoFactorEnrollment> {
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO two_factor_enrollments
         (id, tenant_id, user_id, kind, label, credential_blob, metadata_json, state, activated_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'WEBAUTHN', $4, $5, $6::jsonb, 'ACTIVE', now())`,
      id,
      input.tenantId,
      input.userId,
      input.label,
      input.credentialBlob,
      JSON.stringify(input.metadata),
    );
    return (await this.get({ tenantId: input.tenantId, id }))!;
  }

  // ---------- Recovery codes ----------------------------------------------

  async issueRecoveryCodes(input: {
    tenantId: string;
    userId: string;
  }): Promise<RecoveryCodesIssued> {
    // Revoke any prior recovery-code enrollment for this user — only one
    // active set at a time.
    await this.prisma.$executeRawUnsafe(
      `UPDATE two_factor_enrollments
       SET state = 'REVOKED',
           revoked_at = now(),
           revocation_reason = 'replaced by new code set'
       WHERE user_id = $1::uuid AND kind = 'RECOVERY_CODES' AND state = 'ACTIVE'`,
      input.userId,
    );

    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO two_factor_enrollments
         (id, tenant_id, user_id, kind, label, state, activated_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'RECOVERY_CODES', 'Recovery codes', 'ACTIVE', now())`,
      id,
      input.tenantId,
      input.userId,
    );
    const codes: string[] = [];
    for (let i = 0; i < RECOVERY_CODE_COUNT; i++) {
      const code = formatRecoveryCode(crypto.randomBytes(5));
      codes.push(code);
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO two_factor_recovery_codes (enrollment_id, code_hash)
         VALUES ($1::uuid, $2)`,
        id,
        crypto.createHash('sha256').update(code).digest('hex'),
      );
    }
    const enrollment = (await this.get({ tenantId: input.tenantId, id }))!;
    return { enrollment, codes };
  }

  async consumeRecoveryCode(input: {
    tenantId: string;
    userId: string;
    code: string;
  }): Promise<{ ok: boolean }> {
    const codeHash = crypto.createHash('sha256').update(input.code).digest('hex');
    type Row = { id: string };
    const [row] = await this.prisma.$queryRawUnsafe<Row[]>(
      `UPDATE two_factor_recovery_codes
       SET used_at = now()
       WHERE id = (
         SELECT c.id
         FROM two_factor_recovery_codes c
         JOIN two_factor_enrollments e ON c.enrollment_id = e.id
         WHERE c.code_hash = $1
           AND c.used_at IS NULL
           AND e.user_id = $2::uuid
           AND e.tenant_id = $3::uuid
           AND e.state = 'ACTIVE'
         LIMIT 1
         FOR UPDATE SKIP LOCKED
       )
       RETURNING id`,
      codeHash,
      input.userId,
      input.tenantId,
    );
    return { ok: !!row };
  }

  // ---------- Generic listing + revoke ------------------------------------

  async list(input: { tenantId: string; userId: string }): Promise<TwoFactorEnrollment[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawEnrollment[]>(
      `SELECT id, tenant_id, user_id, kind, label, state, metadata_json,
              last_used_at, failed_attempts, created_at, activated_at, revoked_at
       FROM two_factor_enrollments
       WHERE tenant_id = $1::uuid AND user_id = $2::uuid
       ORDER BY created_at DESC`,
      input.tenantId,
      input.userId,
    );
    return rows.map(toEnrollment);
  }

  async get(input: { tenantId: string; id: string }): Promise<TwoFactorEnrollment | null> {
    const [row] = await this.prisma.$queryRawUnsafe<RawEnrollment[]>(
      `SELECT id, tenant_id, user_id, kind, label, state, metadata_json,
              last_used_at, failed_attempts, created_at, activated_at, revoked_at
       FROM two_factor_enrollments
       WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      input.id,
      input.tenantId,
    );
    return row ? toEnrollment(row) : null;
  }

  async revoke(input: {
    tenantId: string;
    enrollmentId: string;
    reason: string;
  }): Promise<void> {
    const result = await this.prisma.$executeRawUnsafe(
      `UPDATE two_factor_enrollments
       SET state = 'REVOKED', revoked_at = now(), revocation_reason = $3
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND state <> 'REVOKED'`,
      input.enrollmentId,
      input.tenantId,
      input.reason.slice(0, 500),
    );
    if (result === 0) throw new NotFoundException('enrollment not found');
  }

  async hasActiveFactor(userId: string): Promise<boolean> {
    type Row = { count: bigint };
    const [row] = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT COUNT(*)::bigint AS count
       FROM two_factor_enrollments
       WHERE user_id = $1::uuid AND state = 'ACTIVE'
         AND kind IN ('TOTP','WEBAUTHN')`,
      userId,
    );
    return Number(row?.count ?? 0) > 0;
  }
}

// ---------- Helpers --------------------------------------------------------

function base32Encode(buffer: Buffer): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return out;
}

function formatRecoveryCode(buffer: Buffer): string {
  // 5 bytes → 8 base32-ish characters with a hyphen for readability.
  const code = base32Encode(buffer);
  return `${code.slice(0, 4)}-${code.slice(4, 8)}`;
}

interface RawEnrollment {
  id: string;
  tenant_id: string;
  user_id: string;
  kind: TwoFactorKind;
  label: string;
  state: EnrollmentState;
  metadata_json: Record<string, unknown>;
  last_used_at: Date | null;
  failed_attempts: number;
  created_at: Date;
  activated_at: Date | null;
  revoked_at: Date | null;
}

function toEnrollment(r: RawEnrollment): TwoFactorEnrollment {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    userId: r.user_id,
    kind: r.kind,
    label: r.label,
    state: r.state,
    metadata: r.metadata_json,
    lastUsedAt: r.last_used_at?.toISOString() ?? null,
    failedAttempts: r.failed_attempts,
    createdAt: r.created_at.toISOString(),
    activatedAt: r.activated_at?.toISOString() ?? null,
    revokedAt: r.revoked_at?.toISOString() ?? null,
  };
}
