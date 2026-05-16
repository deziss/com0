// Tenant residency migration orchestration.
//
// Five phases, in order: PROVISION → BACKFILL → CUTOVER → VERIFY →
// CLEANUP. Each phase is driven by an external worker that owns the
// regional Postgres + Kafka primitives; this service:
//
//   • holds the row that names the migration
//   • lets the worker advance phases (with the unique-active index
//     enforcing one migration per tenant at a time)
//   • appends to a journal so the compliance vault can render the
//     timeline operators will paste into a regulator response
//
// We keep this separate from `tenant_clones` because residency
// migrations *cut over* — there's a live-traffic switch, not a
// fork — and the compliance shape is different: a residency move is
// a controllable action under GDPR, while a clone is a developer
// convenience.

import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type MigrationPhase =
  | 'PROVISION'
  | 'BACKFILL'
  | 'CUTOVER'
  | 'VERIFY'
  | 'CLEANUP'
  | 'COMPLETED'
  | 'FAILED'
  | 'ROLLED_BACK';

export interface ResidencyMigration {
  id: string;
  tenantId: string;
  sourceRegion: string;
  destinationRegion: string;
  phase: MigrationPhase;
  backfillLagSeconds: number | null;
  parityChecks: Record<string, unknown> | null;
  cutoverStartedAt: string | null;
  cutoverCompletedAt: string | null;
  journal: { phase: MigrationPhase; at: string; note: string }[];
  createdAt: string;
}

const ALLOWED_TRANSITIONS: Record<MigrationPhase, MigrationPhase[]> = {
  PROVISION: ['BACKFILL', 'FAILED'],
  BACKFILL: ['CUTOVER', 'FAILED', 'ROLLED_BACK'],
  CUTOVER: ['VERIFY', 'FAILED', 'ROLLED_BACK'],
  VERIFY: ['CLEANUP', 'CUTOVER', 'FAILED', 'ROLLED_BACK'], // CUTOVER for retry
  CLEANUP: ['COMPLETED', 'FAILED'],
  COMPLETED: [],
  FAILED: ['ROLLED_BACK'],
  ROLLED_BACK: [],
};

@Injectable()
export class ResidencyMigrationService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Lifecycle --------------------------------------------------

  async create(input: {
    tenantId: string;
    destinationRegion: string;
    requestedBy: string;
  }): Promise<ResidencyMigration> {
    const tenantRows = await this.prisma.$queryRawUnsafe<{ id: string; region: string }[]>(
      `SELECT id, region FROM tenants WHERE id = $1::uuid LIMIT 1`,
      input.tenantId,
    );
    const tenant = tenantRows[0];
    if (!tenant) throw new NotFoundException('tenant not found');
    if (tenant.region === input.destinationRegion) {
      throw new BadRequestException('tenant already lives in this region');
    }
    if (!/^[a-z]{2}-[a-z]+-\d$/.test(input.destinationRegion)) {
      throw new BadRequestException('destinationRegion must be a valid region code');
    }

    const id = crypto.randomUUID();
    try {
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO residency_migrations
          (id, tenant_id, source_region, destination_region, requested_by, journal_json)
         VALUES ($1::uuid, $2::uuid, $3, $4, $5::uuid, $6::jsonb)`,
        id,
        input.tenantId,
        tenant.region,
        input.destinationRegion,
        input.requestedBy,
        JSON.stringify([
          { phase: 'PROVISION', at: new Date().toISOString(), note: 'migration requested' },
        ]),
      );
    } catch (err) {
      if (/unique/i.test(err instanceof Error ? err.message : '')) {
        throw new BadRequestException('a residency migration is already in flight for this tenant');
      }
      throw err;
    }
    return this.get(input.tenantId, id);
  }

  async advance(input: {
    tenantId: string;
    id: string;
    nextPhase: MigrationPhase;
    note: string;
    backfillLagSeconds?: number;
    parityChecks?: Record<string, unknown>;
  }): Promise<ResidencyMigration> {
    const current = await this.get(input.tenantId, input.id);
    const allowed = ALLOWED_TRANSITIONS[current.phase];
    if (!allowed.includes(input.nextPhase)) {
      throw new BadRequestException(
        `cannot advance from ${current.phase} to ${input.nextPhase}; allowed: ${allowed.join(', ') || '<none>'}`,
      );
    }

    const journal = [
      ...current.journal,
      { phase: input.nextPhase, at: new Date().toISOString(), note: input.note.slice(0, 500) },
    ];

    const cutoverStartedAt =
      input.nextPhase === 'CUTOVER' && !current.cutoverStartedAt ? new Date() : null;
    const cutoverCompletedAt =
      input.nextPhase === 'VERIFY' && !current.cutoverCompletedAt ? new Date() : null;

    await this.prisma.$executeRawUnsafe(
      `UPDATE residency_migrations
       SET phase = $1, journal_json = $2::jsonb,
           backfill_lag_seconds = COALESCE($3, backfill_lag_seconds),
           parity_checks_json = COALESCE($4::jsonb, parity_checks_json),
           cutover_started_at = COALESCE($5, cutover_started_at),
           cutover_completed_at = COALESCE($6, cutover_completed_at),
           updated_at = now()
       WHERE id = $7::uuid AND tenant_id = $8::uuid`,
      input.nextPhase,
      JSON.stringify(journal),
      input.backfillLagSeconds ?? null,
      input.parityChecks ? JSON.stringify(input.parityChecks) : null,
      cutoverStartedAt,
      cutoverCompletedAt,
      input.id,
      input.tenantId,
    );

    // When CLEANUP finishes, the source has been retained for the
    // regulatory window and we flip the canonical tenant.region. The
    // worker calls advance(COMPLETED) only after the drop.
    if (input.nextPhase === 'COMPLETED') {
      await this.prisma.$executeRawUnsafe(
        `UPDATE tenants SET region = $2, updated_at = now() WHERE id = $1::uuid`,
        input.tenantId,
        current.destinationRegion,
      );
    }

    return this.get(input.tenantId, input.id);
  }

  async rollback(input: { tenantId: string; id: string; note: string }): Promise<ResidencyMigration> {
    const current = await this.get(input.tenantId, input.id);
    if (!ALLOWED_TRANSITIONS[current.phase].includes('ROLLED_BACK')) {
      throw new BadRequestException(`cannot rollback from ${current.phase}`);
    }
    return this.advance({
      tenantId: input.tenantId,
      id: input.id,
      nextPhase: 'ROLLED_BACK',
      note: input.note,
    });
  }

  // ---------- Reads -----------------------------------------------------

  async list(tenantId: string): Promise<ResidencyMigration[]> {
    type Row = RawMigration;
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM residency_migrations WHERE tenant_id = $1::uuid ORDER BY created_at DESC`,
      tenantId,
    );
    return rows.map(toMigration);
  }

  async active(tenantId: string): Promise<ResidencyMigration | null> {
    type Row = RawMigration;
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM residency_migrations
       WHERE tenant_id = $1::uuid
         AND phase NOT IN ('COMPLETED','FAILED','ROLLED_BACK')
       LIMIT 1`,
      tenantId,
    );
    return rows[0] ? toMigration(rows[0]) : null;
  }

  async get(tenantId: string, id: string): Promise<ResidencyMigration> {
    type Row = RawMigration;
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM residency_migrations WHERE id = $1::uuid AND tenant_id = $2::uuid LIMIT 1`,
      id,
      tenantId,
    );
    if (!rows[0]) throw new NotFoundException('migration not found');
    return toMigration(rows[0]);
  }

  // ---------- Internal: cutover guard -----------------------------------
  //
  // Called from the message dispatcher's hot path during CUTOVER. If
  // a tenant is mid-cutover the dispatcher pauses sends for ≤ 60s
  // until the worker reports VERIFY. This is the only place outside
  // the worker that reads cutover state.

  async cutoverGuard(tenantId: string): Promise<{ paused: boolean; until: string | null }> {
    const active = await this.active(tenantId);
    if (!active || active.phase !== 'CUTOVER') {
      return { paused: false, until: null };
    }
    const startedAt = active.cutoverStartedAt ? new Date(active.cutoverStartedAt) : new Date();
    const until = new Date(startedAt.getTime() + 60_000);
    if (until.getTime() < Date.now()) {
      // Cutover stuck — fail the row so traffic resumes.
      await this.advance({
        tenantId,
        id: active.id,
        nextPhase: 'FAILED',
        note: 'cutover exceeded 60s — auto-failed; traffic resumed on source',
      });
      return { paused: false, until: null };
    }
    return { paused: true, until: until.toISOString() };
  }
}

// ---------- Helpers --------------------------------------------------------

interface RawMigration {
  id: string;
  tenant_id: string;
  source_region: string;
  destination_region: string;
  phase: MigrationPhase;
  backfill_lag_seconds: number | null;
  parity_checks_json: Record<string, unknown> | null;
  cutover_started_at: Date | null;
  cutover_completed_at: Date | null;
  journal_json: { phase: MigrationPhase; at: string; note: string }[];
  created_at: Date;
}

function toMigration(r: RawMigration): ResidencyMigration {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    sourceRegion: r.source_region,
    destinationRegion: r.destination_region,
    phase: r.phase,
    backfillLagSeconds: r.backfill_lag_seconds,
    parityChecks: r.parity_checks_json,
    cutoverStartedAt: r.cutover_started_at?.toISOString() ?? null,
    cutoverCompletedAt: r.cutover_completed_at?.toISOString() ?? null,
    journal: r.journal_json ?? [],
    createdAt: r.created_at.toISOString(),
  };
}
