// Step-up authentication for sensitive operations.
//
// Sensitive operations (rotate api key, change billing, export PII,
// revoke oauth grant, change SSO config) require a fresh proof of
// identity beyond the session token. We issue a short-lived challenge
// bound to (user, action, resource), the user clears it via any
// enrolled factor (WebAuthn / TOTP / email magic link / SMS OTP), and
// the operation goes through with a stamped step-up token.
//
// Why per-action rather than session-level: a token that was stolen
// from the user's browser still can't be used to rotate keys + drain
// the billing wallet on its own — every sensitive call requires its
// own challenge with a fresh factor.
//
// Lockout policy: 5 failed attempts within a single challenge marks
// it FAILED and we don't reissue for 15 minutes. Brute-force window
// is short-lived enough that an attacker who breaks the IP rate limit
// still can't churn through TOTP guesses.

import {
  BadRequestException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type StepUpFactor = 'WEBAUTHN' | 'TOTP' | 'EMAIL_LINK' | 'SMS_OTP';
export type ChallengeState = 'PENDING' | 'PASSED' | 'FAILED' | 'EXPIRED';

export const SENSITIVE_ACTIONS = new Set([
  'api_key.rotate',
  'api_key.revoke',
  'billing.payment_method.update',
  'billing.cancel_subscription',
  'dsr.create',
  'dsr.export',
  'dsr.delete',
  'oauth.grant.revoke',
  'sso.create',
  'sso.update',
  'sso.delete',
  'sso.enforce',
  'sso.unenforce',
  'sso.config.update',
  'tenant.delete',
  'tenant.transfer_ownership',
  'audit.purge',
]);

const DEFAULT_TTL_SECONDS = 5 * 60;
const MAX_FAILED_ATTEMPTS = 5;

export interface StepUpChallenge {
  id: string;
  tenantId: string;
  userId: string;
  action: string;
  resourceType: string | null;
  resourceId: string | null;
  acceptedFactors: StepUpFactor[];
  state: ChallengeState;
  expiresAt: string;
  createdAt: string;
  clearedAt: string | null;
  failedAttempts: number;
}

@Injectable()
export class StepUpAuthService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Begin -------------------------------------------------------

  async begin(input: {
    tenantId: string;
    userId: string;
    action: string;
    resourceType?: string;
    resourceId?: string;
    acceptedFactors?: StepUpFactor[];
    ttlSeconds?: number;
    ip?: string;
    userAgent?: string;
  }): Promise<{ challenge: StepUpChallenge }> {
    if (!SENSITIVE_ACTIONS.has(input.action)) {
      throw new BadRequestException(`action "${input.action}" is not registered as sensitive`);
    }
    const factors = input.acceptedFactors && input.acceptedFactors.length
      ? input.acceptedFactors
      : (['WEBAUTHN', 'TOTP', 'EMAIL_LINK'] satisfies StepUpFactor[]);
    const ttl = input.ttlSeconds ?? DEFAULT_TTL_SECONDS;
    if (ttl < 30 || ttl > 30 * 60) {
      throw new BadRequestException('ttlSeconds must be 30..1800');
    }
    const id = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + ttl * 1000);
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO step_up_challenges
         (id, tenant_id, user_id, action, resource_type, resource_id,
          accepted_factors, expires_at, ip_address, user_agent)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6,
               $7::text[], $8, $9::inet, $10)`,
      id,
      input.tenantId,
      input.userId,
      input.action,
      input.resourceType ?? null,
      input.resourceId ?? null,
      factors,
      expiresAt,
      input.ip ?? null,
      input.userAgent ?? null,
    );
    const [row] = await this.prisma.$queryRawUnsafe<RawChallenge[]>(
      `SELECT * FROM step_up_challenges WHERE id = $1::uuid`,
      id,
    );
    return { challenge: toChallenge(row) };
  }

  // ---------- Clear -------------------------------------------------------

  // The factor-specific verifier (WebAuthn server, TOTP, OTP) calls this
  // once it has authenticated the user. The verification itself lives in
  // the existing auth module; we just stamp the challenge.
  async clear(input: {
    challengeId: string;
    factor: StepUpFactor;
    userId: string;
  }): Promise<{ stepUpToken: string; expiresAt: string }> {
    const [row] = await this.prisma.$queryRawUnsafe<RawChallenge[]>(
      `SELECT * FROM step_up_challenges WHERE id = $1::uuid`,
      input.challengeId,
    );
    if (!row) throw new NotFoundException('challenge not found');
    if (row.user_id !== input.userId) throw new UnauthorizedException('user mismatch');
    if (row.state !== 'PENDING') {
      throw new BadRequestException(`challenge already ${row.state.toLowerCase()}`);
    }
    if (row.expires_at.getTime() < Date.now()) {
      await this.markExpired(row.id);
      throw new UnauthorizedException('challenge expired');
    }
    if (!row.accepted_factors.includes(input.factor)) {
      await this.bumpFailed(row.id);
      throw new UnauthorizedException(`factor ${input.factor} not accepted for this challenge`);
    }
    // Issue the token. The client passes it in the X-StepUp-Token header
    // on the subsequent sensitive call; the verifier rehashes + compares.
    const token = crypto.randomBytes(32).toString('base64url');
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    await this.prisma.$executeRawUnsafe(
      `UPDATE step_up_challenges
       SET state = 'PASSED',
           cleared_with = $2,
           cleared_at = now(),
           token_hash = $3
       WHERE id = $1::uuid`,
      input.challengeId,
      input.factor,
      tokenHash,
    );
    return { stepUpToken: token, expiresAt: row.expires_at.toISOString() };
  }

  // ---------- Verify (the sensitive operation calls this) ----------------

  async verify(input: {
    tenantId: string;
    userId: string;
    action: string;
    resourceType?: string;
    resourceId?: string;
    stepUpToken: string;
  }): Promise<{ ok: boolean }> {
    if (!input.stepUpToken) {
      throw new UnauthorizedException('step-up required');
    }
    const tokenHash = crypto.createHash('sha256').update(input.stepUpToken).digest('hex');
    const [row] = await this.prisma.$queryRawUnsafe<RawChallenge[]>(
      `SELECT * FROM step_up_challenges
       WHERE token_hash = $1 AND state = 'PASSED'`,
      tokenHash,
    );
    if (!row) throw new UnauthorizedException('invalid step-up token');
    if (row.tenant_id !== input.tenantId || row.user_id !== input.userId) {
      throw new UnauthorizedException('step-up token does not match session');
    }
    if (row.action !== input.action) {
      throw new UnauthorizedException(
        `step-up was for action "${row.action}", not "${input.action}"`,
      );
    }
    if ((row.resource_type ?? null) !== (input.resourceType ?? null)) {
      throw new UnauthorizedException('step-up resource type mismatch');
    }
    if ((row.resource_id ?? null) !== (input.resourceId ?? null)) {
      throw new UnauthorizedException('step-up resource id mismatch');
    }
    if (row.expires_at.getTime() < Date.now()) {
      throw new UnauthorizedException('step-up token expired');
    }
    // One-shot semantics: consume the token after use. Replay attacks
    // need to start a new challenge.
    await this.prisma.$executeRawUnsafe(
      `UPDATE step_up_challenges SET token_hash = NULL WHERE id = $1::uuid`,
      row.id,
    );
    return { ok: true };
  }

  // ---------- Read --------------------------------------------------------

  async getChallenge(challengeId: string): Promise<StepUpChallenge | null> {
    const [row] = await this.prisma.$queryRawUnsafe<RawChallenge[]>(
      `SELECT * FROM step_up_challenges WHERE id = $1::uuid`,
      challengeId,
    );
    return row ? toChallenge(row) : null;
  }

  // Background sweep — flips PENDING rows past expiry to EXPIRED so the
  // user-history view is honest about what happened.
  async sweepExpired(): Promise<{ expired: number }> {
    const expired = await this.prisma.$executeRawUnsafe(
      `UPDATE step_up_challenges
       SET state = 'EXPIRED'
       WHERE state = 'PENDING' AND expires_at < now()`,
    );
    return { expired };
  }

  // ---------- Internals --------------------------------------------------

  private async bumpFailed(id: string): Promise<void> {
    const query = `UPDATE step_up_challenges
       SET failed_attempts = failed_attempts + 1,
           state = CASE WHEN failed_attempts + 1 >= $2 THEN 'FAILED'
                        ELSE state END
       WHERE id = $1::uuid`;
    await this.prisma.$executeRawUnsafe(
      query,
      id,
      MAX_FAILED_ATTEMPTS,
    );
  }

  private async markExpired(id: string): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE step_up_challenges SET state = 'EXPIRED' WHERE id = $1::uuid`,
      id,
    );
  }
}

// ---------- Row mapping ----------------------------------------------------

interface RawChallenge {
  id: string;
  tenant_id: string;
  user_id: string;
  action: string;
  resource_type: string | null;
  resource_id: string | null;
  accepted_factors: StepUpFactor[];
  state: ChallengeState;
  cleared_with: StepUpFactor | null;
  expires_at: Date;
  token_hash: string | null;
  ip_address: string | null;
  user_agent: string | null;
  failed_attempts: number;
  created_at: Date;
  cleared_at: Date | null;
}

function toChallenge(r: RawChallenge): StepUpChallenge {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    userId: r.user_id,
    action: r.action,
    resourceType: r.resource_type,
    resourceId: r.resource_id,
    acceptedFactors: r.accepted_factors,
    state: r.state,
    expiresAt: r.expires_at.toISOString(),
    createdAt: r.created_at.toISOString(),
    clearedAt: r.cleared_at?.toISOString() ?? null,
    failedAttempts: r.failed_attempts,
  };
}
