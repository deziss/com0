// Bot detection / human verification.
//
// step-up-auth proves *identity*; this proves *humanity*. The flow:
//
//   1. Inbound form / widget / webhook calls `issue()` with the request
//      fingerprint (IP, UA, referrer, timing).
//   2. We compute a HEURISTIC bot_score — a transparent linear weighting
//      of signals (no ML on the hot path; the dashboard can explain
//      "score 73 because: requests from this IP in last hour, missing
//      Accept-Language, scripted timing").
//   3. Low score → return token immediately (PASSED, kind=HEURISTIC).
//   4. Mid score → return a INVISIBLE challenge spec for the client
//      to solve (Turnstile / hCaptcha / reCAPTCHA v3). `clear()` once
//      the provider verifies.
//   5. High score → return an INTERACTIVE challenge (full visible).
//
// The token is one-shot — `verify(token, action)` consumes it so a
// passed challenge can't be replayed across requests.

import {
  BadRequestException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type ChallengeKind = 'HEURISTIC' | 'INVISIBLE' | 'INTERACTIVE';
export type ChallengeState = 'PENDING' | 'PASSED' | 'FAILED' | 'EXPIRED';
export type Provider = 'TURNSTILE' | 'HCAPTCHA' | 'RECAPTCHA_V3' | 'RECAPTCHA_V2' | 'PROOF_OF_WORK';

export interface BotChallenge {
  id: string;
  tenantId: string;
  projectId: string;
  kind: ChallengeKind;
  provider: Provider | null;
  state: ChallengeState;
  botScore: number | null;
  expiresAt: string;
  ipAddress: string | null;
  userAgent: string | null;
  referrer: string | null;
  signals: Record<string, unknown> | null;
  failureReason: string | null;
  createdAt: string;
  clearedAt: string | null;
}

export interface IssueResult {
  challenge: BotChallenge;
  // Cleartext returned ONCE on PASSED (HEURISTIC). Null for PENDING.
  token: string | null;
  // For non-HEURISTIC: instructions for the client.
  clientSpec: { provider: Provider; siteKey?: string } | null;
}

const DEFAULT_TTL_SECONDS = 5 * 60;

@Injectable()
export class BotVerificationService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Config ------------------------------------------------------

  async getConfig(tenantId: string): Promise<{
    provider: Provider;
    escalateInvisibleAtScore: number;
    escalateInteractiveAtScore: number;
    trustedCidrs: string[];
  }> {
    type Row = {
      provider: Provider;
      escalate_invisible_at_score: number;
      escalate_interactive_at_score: number;
      trusted_cidrs: string[];
    };
    const [row] = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT provider, escalate_invisible_at_score, escalate_interactive_at_score, trusted_cidrs
       FROM bot_verification_config WHERE tenant_id = $1::uuid`,
      tenantId,
    );
    if (!row) {
      return {
        provider: 'TURNSTILE',
        escalateInvisibleAtScore: 40,
        escalateInteractiveAtScore: 70,
        trustedCidrs: [],
      };
    }
    return {
      provider: row.provider,
      escalateInvisibleAtScore: row.escalate_invisible_at_score,
      escalateInteractiveAtScore: row.escalate_interactive_at_score,
      trustedCidrs: row.trusted_cidrs,
    };
  }

  async updateConfig(input: {
    tenantId: string;
    provider?: Provider;
    secretRefId?: string;
    escalateInvisibleAtScore?: number;
    escalateInteractiveAtScore?: number;
    trustedCidrs?: string[];
  }): Promise<void> {
    if (input.escalateInvisibleAtScore !== undefined &&
        (input.escalateInvisibleAtScore < 0 || input.escalateInvisibleAtScore > 100)) {
      throw new BadRequestException('escalateInvisibleAtScore must be 0..100');
    }
    if (input.escalateInteractiveAtScore !== undefined &&
        (input.escalateInteractiveAtScore < 0 || input.escalateInteractiveAtScore > 100)) {
      throw new BadRequestException('escalateInteractiveAtScore must be 0..100');
    }
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO bot_verification_config
         (tenant_id, provider, secret_ref_id, escalate_invisible_at_score,
          escalate_interactive_at_score, trusted_cidrs)
       VALUES ($1::uuid,
               COALESCE($2, 'TURNSTILE'),
               $3::uuid,
               COALESCE($4, 40),
               COALESCE($5, 70),
               COALESCE($6::text[], ARRAY[]::TEXT[]))
       ON CONFLICT (tenant_id) DO UPDATE SET
         provider = COALESCE(EXCLUDED.provider, bot_verification_config.provider),
         secret_ref_id = COALESCE(EXCLUDED.secret_ref_id, bot_verification_config.secret_ref_id),
         escalate_invisible_at_score = COALESCE(EXCLUDED.escalate_invisible_at_score, bot_verification_config.escalate_invisible_at_score),
         escalate_interactive_at_score = COALESCE(EXCLUDED.escalate_interactive_at_score, bot_verification_config.escalate_interactive_at_score),
         trusted_cidrs = COALESCE(EXCLUDED.trusted_cidrs, bot_verification_config.trusted_cidrs),
         updated_at = now()`,
      input.tenantId,
      input.provider,
      input.secretRefId,
      input.escalateInvisibleAtScore,
      input.escalateInteractiveAtScore,
      input.trustedCidrs,
    );
  }

  // ---------- Issue + verify ---------------------------------------------

  async issue(input: {
    tenantId: string;
    projectId: string;
    ipAddress?: string;
    userAgent?: string;
    referrer?: string;
    acceptLanguage?: string;
    signals?: Record<string, unknown>;
  }): Promise<IssueResult> {
    const config = await this.getConfig(input.tenantId);

    // Trusted CIDR shortcut.
    if (input.ipAddress && config.trustedCidrs.some((c) => ipMatchesCidr(input.ipAddress!, c))) {
      return this.passImmediately({ ...input, score: 0, reason: 'trusted_cidr' });
    }

    const score = scoreHeuristic({
      ipAddress: input.ipAddress,
      userAgent: input.userAgent,
      referrer: input.referrer,
      acceptLanguage: input.acceptLanguage,
      signals: input.signals,
    });

    if (score < config.escalateInvisibleAtScore) {
      return this.passImmediately({ ...input, score, reason: 'low_score' });
    }

    const kind: ChallengeKind = score < config.escalateInteractiveAtScore ? 'INVISIBLE' : 'INTERACTIVE';
    const id = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + DEFAULT_TTL_SECONDS * 1000);
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO bot_challenges
         (id, tenant_id, project_id, kind, provider, bot_score, expires_at,
          ip_address, user_agent, referrer, accept_language, signals)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7,
               $8::inet, $9, $10, $11, $12::jsonb)`,
      id,
      input.tenantId,
      input.projectId,
      kind,
      config.provider,
      score,
      expiresAt,
      input.ipAddress ?? null,
      input.userAgent ?? null,
      input.referrer ?? null,
      input.acceptLanguage ?? null,
      JSON.stringify(input.signals ?? {}),
    );
    const challenge = (await this.get(id))!;
    return {
      challenge,
      token: null,
      clientSpec: { provider: config.provider, siteKey: undefined },
    };
  }

  // The client posts back the provider token after the user clears the
  // challenge. We verify it and issue our one-shot bearer token.
  async clear(input: {
    challengeId: string;
    providerToken: string;
    providerVerified: boolean;          // result from the provider's verify endpoint
  }): Promise<{ token: string; expiresAt: string }> {
    const [row] = await this.prisma.$queryRawUnsafe<{
      id: string;
      state: ChallengeState;
      expires_at: Date;
    }[]>(
      `SELECT id, state, expires_at FROM bot_challenges WHERE id = $1::uuid`,
      input.challengeId,
    );
    if (!row) throw new NotFoundException('challenge not found');
    if (row.state !== 'PENDING') {
      throw new BadRequestException(`challenge already ${row.state.toLowerCase()}`);
    }
    if (row.expires_at.getTime() < Date.now()) {
      await this.prisma.$executeRawUnsafe(
        `UPDATE bot_challenges SET state = 'EXPIRED' WHERE id = $1::uuid`,
        input.challengeId,
      );
      throw new UnauthorizedException('challenge expired');
    }
    if (!input.providerVerified) {
      await this.prisma.$executeRawUnsafe(
        `UPDATE bot_challenges SET state = 'FAILED', failure_reason = 'provider_rejected' WHERE id = $1::uuid`,
        input.challengeId,
      );
      throw new UnauthorizedException('provider rejected the token');
    }
    const token = crypto.randomBytes(32).toString('base64url');
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    await this.prisma.$executeRawUnsafe(
      `UPDATE bot_challenges
       SET state = 'PASSED', cleared_at = now(), token_hash = $2
       WHERE id = $1::uuid`,
      input.challengeId,
      tokenHash,
    );
    return { token, expiresAt: row.expires_at.toISOString() };
  }

  // Gated handler calls this once. Token is consumed atomically — replay
  // attempts fail with "invalid token".
  async verify(input: { token: string }): Promise<{ ok: boolean; challengeId: string | null }> {
    if (!input.token) throw new UnauthorizedException('no token');
    const tokenHash = crypto.createHash('sha256').update(input.token).digest('hex');
    type Row = { id: string; expires_at: Date };
    const [row] = await this.prisma.$queryRawUnsafe<Row[]>(
      `UPDATE bot_challenges
       SET token_hash = NULL
       WHERE token_hash = $1 AND state = 'PASSED' AND expires_at > now()
       RETURNING id, expires_at`,
      tokenHash,
    );
    if (!row) throw new UnauthorizedException('invalid or expired token');
    return { ok: true, challengeId: row.id };
  }

  // ---------- Sweep -------------------------------------------------------

  async sweepExpired(): Promise<{ expired: number }> {
    const expired = await this.prisma.$executeRawUnsafe(
      `UPDATE bot_challenges
       SET state = 'EXPIRED'
       WHERE state = 'PENDING' AND expires_at < now()`,
    );
    return { expired };
  }

  // ---------- Read --------------------------------------------------------

  async get(id: string): Promise<BotChallenge | null> {
    const [row] = await this.prisma.$queryRawUnsafe<RawChallenge[]>(
      `SELECT * FROM bot_challenges WHERE id = $1::uuid`,
      id,
    );
    return row ? toChallenge(row) : null;
  }

  async recent(input: { tenantId: string; limit?: number }): Promise<BotChallenge[]> {
    const limit = Math.min(input.limit ?? 100, 500);
    const rows = await this.prisma.$queryRawUnsafe<RawChallenge[]>(
      `SELECT * FROM bot_challenges
       WHERE tenant_id = $1::uuid
       ORDER BY created_at DESC
       LIMIT $2`,
      input.tenantId,
      limit,
    );
    return rows.map(toChallenge);
  }

  async stats(tenantId: string): Promise<{
    state: ChallengeState;
    count: number;
  }[]> {
    type Row = { state: ChallengeState; count: bigint };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT state, COUNT(*)::bigint AS count
       FROM bot_challenges
       WHERE tenant_id = $1::uuid AND created_at >= now() - INTERVAL '7 days'
       GROUP BY state`,
      tenantId,
    );
    return rows.map((r) => ({ state: r.state, count: Number(r.count) }));
  }

  // ---------- Internals --------------------------------------------------

  private async passImmediately(input: {
    tenantId: string;
    projectId: string;
    ipAddress?: string;
    userAgent?: string;
    referrer?: string;
    acceptLanguage?: string;
    signals?: Record<string, unknown>;
    score: number;
    reason: string;
  }): Promise<IssueResult> {
    const id = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + DEFAULT_TTL_SECONDS * 1000);
    const token = crypto.randomBytes(32).toString('base64url');
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO bot_challenges
         (id, tenant_id, project_id, kind, bot_score, state, expires_at,
          ip_address, user_agent, referrer, accept_language, signals,
          token_hash, cleared_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'HEURISTIC', $4, 'PASSED', $5,
               $6::inet, $7, $8, $9, $10::jsonb,
               $11, now())`,
      id,
      input.tenantId,
      input.projectId,
      input.score,
      expiresAt,
      input.ipAddress ?? null,
      input.userAgent ?? null,
      input.referrer ?? null,
      input.acceptLanguage ?? null,
      JSON.stringify({ ...(input.signals ?? {}), pass_reason: input.reason }),
      tokenHash,
    );
    return { challenge: (await this.get(id))!, token, clientSpec: null };
  }
}

// ---------- Heuristics -----------------------------------------------------

function scoreHeuristic(input: {
  ipAddress?: string;
  userAgent?: string;
  referrer?: string;
  acceptLanguage?: string;
  signals?: Record<string, unknown>;
}): number {
  let score = 0;
  // Missing UA or obvious bot UA.
  if (!input.userAgent) score += 35;
  else if (/curl|wget|python-requests|httpie|axios\/|node-fetch|bot|crawler|spider/i.test(input.userAgent)) score += 50;
  // Missing Accept-Language is suspicious for human form posts.
  if (!input.acceptLanguage) score += 15;
  // No referrer on a form that should have one.
  if (!input.referrer) score += 10;
  // Caller-provided signals are honored. timing_ms_to_submit < 500ms is
  // scripted-form territory.
  const submitMs = Number((input.signals ?? {})['timing_ms_to_submit'] ?? 0);
  if (submitMs > 0 && submitMs < 500) score += 30;
  if ((input.signals ?? {})['headless'] === true) score += 40;
  if ((input.signals ?? {})['webdriver'] === true) score += 40;
  return Math.max(0, Math.min(100, score));
}

function ipMatchesCidr(ip: string, cidr: string): boolean {
  // Tiny IPv4 CIDR check — IPv6 falls back to exact match.
  const slash = cidr.indexOf('/');
  if (slash < 0) return ip === cidr;
  const network = cidr.slice(0, slash);
  const bits = Number(cidr.slice(slash + 1));
  if (!ip.includes('.') || !network.includes('.')) {
    return ip === network;
  }
  const ipInt = ipv4ToInt(ip);
  const netInt = ipv4ToInt(network);
  if (ipInt === null || netInt === null) return false;
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (ipInt & mask) === (netInt & mask);
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let acc = 0;
  for (const p of parts) {
    const n = Number(p);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    acc = (acc * 256) + n;
  }
  return acc >>> 0;
}

interface RawChallenge {
  id: string;
  tenant_id: string;
  project_id: string;
  kind: ChallengeKind;
  provider: Provider | null;
  state: ChallengeState;
  bot_score: number | null;
  expires_at: Date;
  ip_address: string | null;
  user_agent: string | null;
  referrer: string | null;
  signals: Record<string, unknown> | null;
  failure_reason: string | null;
  created_at: Date;
  cleared_at: Date | null;
}

function toChallenge(r: RawChallenge): BotChallenge {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    projectId: r.project_id,
    kind: r.kind,
    provider: r.provider,
    state: r.state,
    botScore: r.bot_score,
    expiresAt: r.expires_at.toISOString(),
    ipAddress: r.ip_address,
    userAgent: r.user_agent,
    referrer: r.referrer,
    signals: r.signals,
    failureReason: r.failure_reason,
    createdAt: r.created_at.toISOString(),
    clearedAt: r.cleared_at?.toISOString() ?? null,
  };
}
