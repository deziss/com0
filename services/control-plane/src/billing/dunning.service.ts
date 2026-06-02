// Dunning — automated recovery for failed renewals.
//
// Provider charge fails → Stripe / Razorpay webhook lands → we open a
// dunning_state row and run the retry schedule:
//
//   day 0  : in-app banner + email
//   day 3  : email + in-app
//   day 7  : email + SMS (if phone on file) + agency-style copy
//   day 14 : final notice
//   day 21 : downgrade to Free / suspend
//
// Each step bumps ``attempt`` and stamps ``next_attempt_at``; a daily
// cron sweeps for due rows and re-triggers the provider charge.

import { Injectable } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';

export type DunningStage = 'pending' | 'soft' | 'firm' | 'final' | 'suspended' | 'recovered';

const STAGE_SCHEDULE: Record<DunningStage, { nextDays: number; nextStage: DunningStage }> = {
  pending:    { nextDays: 3,  nextStage: 'soft' },
  soft:       { nextDays: 4,  nextStage: 'firm' },
  firm:       { nextDays: 7,  nextStage: 'final' },
  final:      { nextDays: 7,  nextStage: 'suspended' },
  suspended:  { nextDays: 0,  nextStage: 'suspended' },
  recovered:  { nextDays: 0,  nextStage: 'recovered' },
};

@Injectable()
export class DunningService {
  constructor(private readonly prisma: PrismaService) {}

  /** Provider webhook signalled a failed charge. Opens or advances dunning. */
  async open(opts: {
    tenantId: string;
    invoiceId: string;
    provider: 'stripe' | 'razorpay';
    amountMicros: number;
    currency: string;
    reason?: string;
  }): Promise<{ id: string; stage: DunningStage; nextAt: Date }> {
    const next = nextAtFrom('pending');
    const query = `INSERT INTO dunning_state
         (tenant_id, invoice_id, provider, amount_micros, currency, reason,
          stage, attempt, next_attempt_at)
       VALUES ($1::uuid, $2, $3, $4, $5, $6, 'pending', 0, $7)
       ON CONFLICT (tenant_id, invoice_id) DO UPDATE
         SET stage = 'pending', next_attempt_at = EXCLUDED.next_attempt_at,
             reason = EXCLUDED.reason
       RETURNING id`;
    const rows = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      query,
      opts.tenantId, opts.invoiceId, opts.provider, opts.amountMicros,
      opts.currency, opts.reason ?? null, next,
    );
    return { id: rows[0]!.id, stage: 'pending', nextAt: next };
  }

  /** Mark the row as recovered when a follow-up charge succeeds. */
  async recover(tenantId: string, invoiceId: string): Promise<void> {
    const query = `UPDATE dunning_state
       SET stage = 'recovered', recovered_at = now()
       WHERE tenant_id = $1::uuid AND invoice_id = $2 AND stage <> 'recovered'`;
    await this.prisma.$executeRawUnsafe(
      query,
      tenantId, invoiceId,
    );
  }

  /** Cron sweep — return everything due, caller fires the retries. */
  async due(limit = 100): Promise<{ id: string; tenantId: string; stage: DunningStage }[]> {
    const query = `SELECT id, tenant_id AS "tenantId", stage
       FROM dunning_state
       WHERE next_attempt_at <= now() AND stage NOT IN ('recovered','suspended')
       ORDER BY next_attempt_at ASC
       LIMIT $1`;
    return this.prisma.$queryRawUnsafe(
      query,
      limit,
    );
  }

  /** Advance one row's stage. The cron loop calls this after attempting the retry. */
  async advance(id: string, retrySucceeded: boolean): Promise<DunningStage> {
    if (retrySucceeded) {
      const query = `UPDATE dunning_state SET stage = 'recovered', recovered_at = now() WHERE id = $1::uuid`;
      await this.prisma.$executeRawUnsafe(
        query,
        id,
      );
      return 'recovered';
    }
    const query = `SELECT stage FROM dunning_state WHERE id = $1::uuid`;
    const rows = await this.prisma.$queryRawUnsafe<{ stage: DunningStage }[]>(
      query,
      id,
    );
    const current = rows[0]?.stage ?? 'pending';
    const next = STAGE_SCHEDULE[current];
    const nextAt = nextAtFrom(next.nextStage);
    const updateQuery = `UPDATE dunning_state
       SET stage = $2, attempt = attempt + 1, next_attempt_at = $3, last_attempt_at = now()
       WHERE id = $1::uuid`;
    await this.prisma.$executeRawUnsafe(
      updateQuery,
      id, next.nextStage, nextAt,
    );
    return next.nextStage;
  }
}

function nextAtFrom(stage: DunningStage): Date {
  const days = STAGE_SCHEDULE[stage].nextDays;
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000);
}
