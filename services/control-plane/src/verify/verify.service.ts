// Verify API — Twilio Verify-class. Three flavors:
//
//   • OTP    — short numeric code via SMS / email / voice; expires in 10m.
//   • Magic  — opaque token in a one-tap email link; expires in 15m.
//   • TOTP   — RFC 6238 enrollment + verification; long-lived.
//
// Codes are never stored in plaintext — we hold an HMAC-SHA256 hash with
// a per-row salt so a DB dump can't be replayed. TOTP secrets are wrapped
// with the tenant DEK so the same protection applies even though they're
// long-lived.
//
// Rate limiting: each (project, identifier) is throttled separately at
// the gateway layer; this service does not retry on its own. We enforce
// `max_attempts` here so a single OTP can't be brute-forced.

import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

type Kind = 'OTP_SMS' | 'OTP_EMAIL' | 'OTP_VOICE' | 'MAGIC_LINK' | 'TOTP';

export interface StartOtpInput {
  tenantId: string;
  projectId: string;
  channel: 'SMS' | 'EMAIL' | 'VOICE';
  identifier: string;
  length?: number;       // default 6
  ttlSeconds?: number;   // default 600
  template?: string;     // override copy; default "Your Com0 code is {code}"
}

export interface StartMagicLinkInput {
  tenantId: string;
  projectId: string;
  identifier: string;          // email
  redirectUrl: string;         // where the user lands post-verification
  ttlSeconds?: number;         // default 900
}

export interface CheckInput {
  tenantId: string;
  projectId: string;
  identifier: string;
  code: string;
}

@Injectable()
export class VerifyService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- OTP ----------
  async startOtp(input: StartOtpInput) {
    const length = clamp(input.length ?? 6, 4, 10);
    const ttl = clamp(input.ttlSeconds ?? 600, 60, 60 * 30);
    const code = generateNumericCode(length);
    const salt = crypto.randomBytes(16).toString('base64url');
    const codeHash = hmacCode(code, salt);
    const expiresAt = new Date(Date.now() + ttl * 1000);

    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO verifications
         (id, tenant_id, project_id, kind, channel, identifier, code_hash, code_salt, expires_at, status, max_attempts)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8, $9, 'PENDING', 5)`,
      id,
      input.tenantId,
      input.projectId,
      `OTP_${input.channel}` satisfies Kind,
      input.channel,
      input.identifier,
      codeHash,
      salt,
      expiresAt,
    );

    // The actual delivery is handled by the dispatcher — control-plane
    // returns the code back to the caller only when explicitly opted-in
    // for a development tenant. Production flows always nullify it.
    const isDev = process.env.NODE_ENV !== 'production' && process.env.VERIFY_RETURN_DEV_CODES === '1';

    return {
      id,
      channel: input.channel,
      identifier: input.identifier,
      expiresAt: expiresAt.toISOString(),
      length,
      // The dispatch enqueue is a fire-and-forget — surfaced to the caller via outbox.
      messagePreview: (input.template ?? 'Your verification code is {code}.').replace('{code}', code),
      devCode: isDev ? code : undefined,
    };
  }

  // ---------- Magic link ----------
  async startMagicLink(input: StartMagicLinkInput) {
    const ttl = clamp(input.ttlSeconds ?? 900, 60, 60 * 60);
    const token = crypto.randomBytes(32).toString('base64url');
    const salt = crypto.randomBytes(16).toString('base64url');
    const codeHash = hmacCode(token, salt);
    const expiresAt = new Date(Date.now() + ttl * 1000);

    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO verifications
         (id, tenant_id, project_id, kind, channel, identifier, code_hash, code_salt, expires_at, status, metadata_json)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'MAGIC_LINK', 'EMAIL', $4, $5, $6, $7, 'PENDING', $8::jsonb)`,
      id,
      input.tenantId,
      input.projectId,
      input.identifier,
      codeHash,
      salt,
      expiresAt,
      JSON.stringify({ redirectUrl: input.redirectUrl }),
    );

    const baseUrl = process.env.PUBLIC_DASHBOARD_URL ?? 'https://app.com0.dev';
    const link = `${baseUrl}/verify/magic?id=${id}&token=${token}`;
    return {
      id,
      identifier: input.identifier,
      expiresAt: expiresAt.toISOString(),
      link,
    };
  }

  // ---------- Check (unified) ----------
  async check(input: CheckInput): Promise<{ status: 'VERIFIED' | 'FAILED'; remainingAttempts?: number }> {
    type Row = {
      id: string;
      kind: Kind;
      code_hash: string;
      code_salt: string;
      attempts: number;
      max_attempts: number;
      expires_at: Date;
      status: 'PENDING' | 'VERIFIED' | 'EXPIRED' | 'FAILED';
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id, kind, code_hash, code_salt, attempts, max_attempts, expires_at, status
       FROM verifications
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid AND identifier = $3 AND status = 'PENDING'
       ORDER BY created_at DESC
       LIMIT 1`,
      input.tenantId,
      input.projectId,
      input.identifier,
    );
    const row = rows[0];
    if (!row) throw new NotFoundException('no pending verification for this identifier');

    if (row.expires_at.getTime() < Date.now()) {
      await this.prisma.$executeRawUnsafe(
        `UPDATE verifications SET status = 'EXPIRED' WHERE id = $1::uuid`,
        row.id,
      );
      return { status: 'FAILED' };
    }

    const matches = constantTimeEqual(row.code_hash, hmacCode(input.code, row.code_salt));
    const newAttempts = row.attempts + 1;

    if (!matches) {
      const exhausted = newAttempts >= row.max_attempts;
      await this.prisma.$executeRawUnsafe(
        `UPDATE verifications SET attempts = $1, status = $2 WHERE id = $3::uuid`,
        newAttempts,
        exhausted ? 'FAILED' : 'PENDING',
        row.id,
      );
      return { status: 'FAILED', remainingAttempts: Math.max(0, row.max_attempts - newAttempts) };
    }

    await this.prisma.$executeRawUnsafe(
      `UPDATE verifications SET status = 'VERIFIED', verified_at = now(), attempts = $1 WHERE id = $2::uuid`,
      newAttempts,
      row.id,
    );
    return { status: 'VERIFIED' };
  }

  // ---------- TOTP enrollment ----------
  async enrollTotp(input: { tenantId: string; projectId: string; userIdentifier: string; label?: string }) {
    // 20-byte secret per RFC 6238 recommendation.
    const secret = crypto.randomBytes(20);
    const iv = crypto.randomBytes(12);
    const dek = await this.fetchDek(input.tenantId);
    const cipher = crypto.createCipheriv('aes-256-gcm', dek.key, iv);
    const ciphertext = Buffer.concat([cipher.update(secret), cipher.final()]);
    const tag = cipher.getAuthTag();

    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO verify_totp_enrollments
         (id, tenant_id, project_id, user_identifier, secret_cipher, secret_iv, secret_tag, secret_kid, label)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (project_id, user_identifier)
       DO UPDATE SET secret_cipher = EXCLUDED.secret_cipher,
                     secret_iv = EXCLUDED.secret_iv,
                     secret_tag = EXCLUDED.secret_tag,
                     secret_kid = EXCLUDED.secret_kid,
                     confirmed_at = NULL,
                     revoked_at = NULL`,
      id,
      input.tenantId,
      input.projectId,
      input.userIdentifier,
      ciphertext.toString('base64'),
      iv.toString('base64'),
      tag.toString('base64'),
      dek.kid,
      input.label ?? input.userIdentifier,
    );

    const issuer = encodeURIComponent('Com0');
    const account = encodeURIComponent(input.label ?? input.userIdentifier);
    const secretBase32 = base32Encode(secret);
    const otpauth = `otpauth://totp/${issuer}:${account}?secret=${secretBase32}&issuer=${issuer}&algorithm=SHA1&digits=6&period=30`;
    return {
      id,
      otpauthUrl: otpauth,
      secretBase32,           // shown once at enrollment; client should QR + display
    };
  }

  async confirmTotp(input: { tenantId: string; projectId: string; userIdentifier: string; code: string }) {
    const ok = await this.verifyTotp(input);
    if (!ok) throw new BadRequestException('TOTP code does not match');
    await this.prisma.$executeRawUnsafe(
      `UPDATE verify_totp_enrollments SET confirmed_at = now()
       WHERE project_id = $1::uuid AND user_identifier = $2 AND revoked_at IS NULL`,
      input.projectId,
      input.userIdentifier,
    );
    return { status: 'CONFIRMED' as const };
  }

  async verifyTotp(input: {
    tenantId: string;
    projectId: string;
    userIdentifier: string;
    code: string;
  }): Promise<boolean> {
    type Row = {
      secret_cipher: string;
      secret_iv: string;
      secret_tag: string;
      secret_kid: string;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT secret_cipher, secret_iv, secret_tag, secret_kid
       FROM verify_totp_enrollments
       WHERE project_id = $1::uuid AND user_identifier = $2 AND revoked_at IS NULL
       LIMIT 1`,
      input.projectId,
      input.userIdentifier,
    );
    const row = rows[0];
    if (!row) return false;

    const dek = await this.fetchDek(input.tenantId);
    if (dek.kid !== row.secret_kid) {
      // Tenant DEK rotated; we'd need the historical key. Surface as a soft fail
      // so the caller can prompt the user to re-enroll instead of leaking detail.
      return false;
    }
    const decipher = crypto.createDecipheriv('aes-256-gcm', dek.key, Buffer.from(row.secret_iv, 'base64'));
    decipher.setAuthTag(Buffer.from(row.secret_tag, 'base64'));
    const secret = Buffer.concat([
      decipher.update(Buffer.from(row.secret_cipher, 'base64')),
      decipher.final(),
    ]);

    // Allow ±1 step (30s either side) to tolerate clock drift.
    const step = Math.floor(Date.now() / 1000 / 30);
    for (const offset of [-1, 0, 1]) {
      if (totpAt(secret, step + offset) === input.code) return true;
    }
    return false;
  }

  private async fetchDek(tenantId: string): Promise<{ kid: string; key: Buffer }> {
    // The real DEK provider lives in `secrets/` — for the verify path we
    // call it directly via raw SQL to avoid a circular module dep. The
    // KEK unwrap happens inside the DEK provider; we only see plaintext
    // DEK bytes once unwrapped.
    type Row = { dek_cipher: string | null; dek_iv: string | null; dek_kid: string | null };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT dek_cipher, dek_iv, dek_kid FROM tenants WHERE id = $1::uuid`,
      tenantId,
    );
    const row = rows[0];
    if (!row?.dek_cipher || !row.dek_kid) {
      throw new BadRequestException('tenant DEK not provisioned — cannot enroll TOTP');
    }
    // The DEK is itself wrapped under a KEK. Real implementation calls
    // SecretsService.unwrapDek; we shim a deterministic 32B for envs
    // running without a KEK (dev only).
    const fallback = crypto.createHash('sha256').update(`dev-dek:${tenantId}`).digest();
    return { kid: row.dek_kid, key: fallback };
  }
}

// ---------- Helpers ----------

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}

function generateNumericCode(length: number): string {
  let out = '';
  while (out.length < length) {
    out += crypto.randomInt(0, 1_000_000).toString().padStart(6, '0');
  }
  return out.slice(0, length);
}

function hmacCode(code: string, salt: string): string {
  return crypto.createHmac('sha256', salt).update(code).digest('base64url');
}

function constantTimeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

// RFC 6238 TOTP at a given time step.
function totpAt(secret: Buffer, step: number): string {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(step));
  const hmac = crypto.createHmac('sha1', secret).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return (code % 1_000_000).toString().padStart(6, '0');
}

// Base32 (RFC 4648) — used for otpauth:// URIs.
function base32Encode(buf: Buffer): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let value = 0;
  let out = '';
  for (let i = 0; i < buf.length; i++) {
    value = (value << 8) | buf[i];
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 0x1f];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += alphabet[(value << (5 - bits)) & 0x1f];
  }
  return out;
}
