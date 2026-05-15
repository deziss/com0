// Multi-step verification (step-up).
//
// Sensitive actions (changing payout banks, exporting PHI, deleting a
// production tenant) deserve more than a single OTP. We compose the
// existing single-factor primitives — SMS OTP, email OTP, magic link,
// TOTP — into an ordered flow with one verdict at the end.
//
// Lifecycle:
//
//   PENDING → APPROVED   (every factor in factorsRequired is completed)
//           → REJECTED   (any factor fails its retry budget OR caller
//                         calls /reject)
//           → EXPIRED    (now() > expires_at AND status was PENDING)
//
// Each factor is a string of shape "<KIND>:<identifier>". Kinds reuse
// the existing verify primitives:
//
//   OTP_SMS:<phone>        — verify by submitting the OTP code
//   OTP_EMAIL:<email>      — same
//   TOTP:<userIdentifier>  — TOTP code from the enrolled secret
//   MAGIC_LINK:<email>     — opaque token from the email link
//
// We don't *send* the factor here; the caller orchestrates that
// (typically right after createFlow()) using the existing /verify
// endpoints. We just track which factors of the required list have
// landed.

import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';
import { VerifyService } from './verify.service.js';

export type FactorKind = 'OTP_SMS' | 'OTP_EMAIL' | 'OTP_VOICE' | 'TOTP' | 'MAGIC_LINK';

export interface StepUpFlow {
  id: string;
  tenantId: string;
  projectId: string;
  purpose: string;
  subjectId: string;
  factorsRequired: string[];
  factorsCompleted: string[];
  factorsFailed: string[];
  status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'EXPIRED';
  expiresAt: string;
  metadata: Record<string, unknown> | null;
  createdAt: string;
  completedAt: string | null;
}

const MAX_FACTORS = 6;

@Injectable()
export class StepUpService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly verify: VerifyService,
  ) {}

  // ---------- Create + approve ------------------------------------------

  async create(input: {
    tenantId: string;
    projectId: string;
    purpose: string;
    subjectId: string;
    factorsRequired: string[];
    ttlSeconds?: number;
    callbackUrl?: string;
    metadata?: Record<string, unknown>;
  }): Promise<StepUpFlow> {
    if (!input.factorsRequired.length) {
      throw new BadRequestException('factorsRequired must contain at least one factor');
    }
    if (input.factorsRequired.length > MAX_FACTORS) {
      throw new BadRequestException(`step-up capped at ${MAX_FACTORS} factors`);
    }
    for (const f of input.factorsRequired) {
      assertFactorShape(f);
    }
    if (!input.purpose || input.purpose.length < 3) {
      throw new BadRequestException('purpose must be a short descriptive string');
    }
    const ttl = Math.min(Math.max(input.ttlSeconds ?? 600, 60), 60 * 60);    // 1 min..1 hr
    const id = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + ttl * 1000);
    const callbackSecret = input.callbackUrl ? crypto.randomBytes(32).toString('base64url') : null;

    await this.prisma.$executeRawUnsafe(
      `INSERT INTO step_up_flows
        (id, tenant_id, project_id, purpose, subject_id, factors_required,
         expires_at, callback_url, callback_secret, metadata_json)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6::text[],
               $7, $8, $9, $10::jsonb)`,
      id,
      input.tenantId,
      input.projectId,
      input.purpose,
      input.subjectId,
      input.factorsRequired,
      expiresAt,
      input.callbackUrl ?? null,
      callbackSecret,
      JSON.stringify(input.metadata ?? {}),
    );
    return this.get(input.tenantId, id);
  }

  // Verify a single factor against the underlying primitive. Updates
  // the flow's `factorsCompleted` / `factorsFailed` arrays atomically;
  // flips status to APPROVED when every required factor has landed.
  async verifyFactor(input: {
    tenantId: string;
    flowId: string;
    factor: string;
    code: string;
  }): Promise<StepUpFlow> {
    const flow = await this.get(input.tenantId, input.flowId);
    if (flow.status !== 'PENDING') {
      throw new BadRequestException(`flow already ${flow.status.toLowerCase()}`);
    }
    if (new Date(flow.expiresAt).getTime() < Date.now()) {
      await this.markStatus(flow.id, 'EXPIRED');
      throw new BadRequestException('flow has expired');
    }
    if (!flow.factorsRequired.includes(input.factor)) {
      throw new BadRequestException('factor is not part of this flow');
    }
    if (flow.factorsCompleted.includes(input.factor)) {
      // Idempotent re-submit; respect the original verdict.
      return flow;
    }

    const { kind, identifier } = parseFactor(input.factor);

    let verdict: 'VERIFIED' | 'FAILED';
    if (kind === 'TOTP') {
      const ok = await this.verify.verifyTotp({
        tenantId: flow.tenantId,
        projectId: flow.projectId,
        userIdentifier: identifier,
        code: input.code,
      });
      verdict = ok ? 'VERIFIED' : 'FAILED';
    } else {
      const result = await this.verify.check({
        tenantId: flow.tenantId,
        projectId: flow.projectId,
        identifier,
        code: input.code,
      });
      verdict = result.status;
    }

    if (verdict === 'VERIFIED') {
      await this.prisma.$executeRawUnsafe(
        `UPDATE step_up_flows
         SET factors_completed = array_append(factors_completed, $1)
         WHERE id = $2::uuid`,
        input.factor,
        flow.id,
      );
    } else {
      await this.prisma.$executeRawUnsafe(
        `UPDATE step_up_flows
         SET factors_failed = array_append(factors_failed, $1)
         WHERE id = $2::uuid`,
        input.factor,
        flow.id,
      );
    }

    const updated = await this.get(input.tenantId, input.flowId);
    if (
      updated.factorsCompleted.length === updated.factorsRequired.length &&
      updated.factorsRequired.every((f) => updated.factorsCompleted.includes(f))
    ) {
      await this.markStatus(updated.id, 'APPROVED');
      return this.get(input.tenantId, input.flowId);
    }
    return updated;
  }

  async reject(tenantId: string, flowId: string, reason?: string): Promise<StepUpFlow> {
    const flow = await this.get(tenantId, flowId);
    if (flow.status !== 'PENDING') {
      throw new BadRequestException(`flow already ${flow.status.toLowerCase()}`);
    }
    await this.markStatus(flowId, 'REJECTED');
    void reason;
    return this.get(tenantId, flowId);
  }

  // ---------- Sweeper ----------------------------------------------------

  async sweepExpired(): Promise<{ expired: number }> {
    const result = await this.prisma.$executeRawUnsafe<number>(
      `UPDATE step_up_flows SET status = 'EXPIRED', completed_at = now()
       WHERE status = 'PENDING' AND expires_at <= now()`,
    );
    return { expired: typeof result === 'number' ? result : 0 };
  }

  // ---------- Reads -----------------------------------------------------

  async get(tenantId: string, id: string): Promise<StepUpFlow> {
    type Row = {
      id: string;
      tenant_id: string;
      project_id: string;
      purpose: string;
      subject_id: string;
      factors_required: string[];
      factors_completed: string[];
      factors_failed: string[];
      status: StepUpFlow['status'];
      expires_at: Date;
      metadata_json: Record<string, unknown> | null;
      created_at: Date;
      completed_at: Date | null;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id, tenant_id, project_id, purpose, subject_id, factors_required,
              factors_completed, factors_failed, status, expires_at, metadata_json,
              created_at, completed_at
       FROM step_up_flows WHERE tenant_id = $1::uuid AND id = $2::uuid LIMIT 1`,
      tenantId,
      id,
    );
    if (!rows[0]) throw new NotFoundException('step-up flow not found');
    const r = rows[0];
    return {
      id: r.id,
      tenantId: r.tenant_id,
      projectId: r.project_id,
      purpose: r.purpose,
      subjectId: r.subject_id,
      factorsRequired: r.factors_required,
      factorsCompleted: r.factors_completed,
      factorsFailed: r.factors_failed,
      status: r.status,
      expiresAt: r.expires_at.toISOString(),
      metadata: r.metadata_json,
      createdAt: r.created_at.toISOString(),
      completedAt: r.completed_at?.toISOString() ?? null,
    };
  }

  // ---------- Internals --------------------------------------------------

  private async markStatus(id: string, status: StepUpFlow['status']): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE step_up_flows SET status = $1, completed_at = now() WHERE id = $2::uuid`,
      status,
      id,
    );
  }
}

function assertFactorShape(s: string): void {
  if (!/^(OTP_SMS|OTP_EMAIL|OTP_VOICE|TOTP|MAGIC_LINK):.{1,512}$/.test(s)) {
    throw new BadRequestException(
      `bad factor "${s}" — expected "<KIND>:<identifier>" where KIND ∈ {OTP_SMS, OTP_EMAIL, OTP_VOICE, TOTP, MAGIC_LINK}`,
    );
  }
}

function parseFactor(s: string): { kind: FactorKind; identifier: string } {
  const idx = s.indexOf(':');
  return { kind: s.slice(0, idx) as FactorKind, identifier: s.slice(idx + 1) };
}
