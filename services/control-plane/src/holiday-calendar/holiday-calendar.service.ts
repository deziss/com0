// Project holiday calendar.
//
// Single source of truth for "is today a holiday?" — consumed by
// out-of-office, quiet-hours, SLA, scheduled-reports. We support two
// modes:
//
//   1. Hand-entered rows for one-off / company-specific closures.
//   2. Country subscriptions — opt the project into all PUBLIC holidays
//      of a country code; a worker materializes them into the per-
//      project table from the global catalog.
//
// Two reasons we materialize instead of joining at read time:
//   • Read latency: every SLA check on every inbound message hits this
//     table — direct lookup beats join + filter.
//   • Override semantics: a project can locally edit ("half-day this
//     year") without forking the global catalog. The next sync skips
//     rows the project has touched.

import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type HolidayKind = 'PUBLIC' | 'COMPANY' | 'OBSERVED';

export interface HolidayEntry {
  id: string;
  tenantId: string;
  projectId: string;
  name: string;
  observedOn: string;        // YYYY-MM-DD
  kind: HolidayKind;
  source: string;
  halfDay: boolean;
  notes: string | null;
  createdAt: string;
  createdBy: string | null;
}

@Injectable()
export class HolidayCalendarService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- CRUD on per-project entries ---------------------------------

  async addEntry(input: {
    tenantId: string;
    projectId: string;
    name: string;
    observedOn: string;
    kind?: HolidayKind;
    halfDay?: boolean;
    notes?: string;
    createdBy: string;
  }): Promise<HolidayEntry> {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.observedOn)) {
      throw new BadRequestException('observedOn must be YYYY-MM-DD');
    }
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO holiday_calendar_entries
         (id, tenant_id, project_id, name, observed_on, kind, source, half_day, notes, created_by)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::date, COALESCE($6, 'PUBLIC'),
               'CUSTOM', COALESCE($7, FALSE), $8, $9::uuid)
       ON CONFLICT (project_id, observed_on, name) DO NOTHING`,
      id,
      input.tenantId,
      input.projectId,
      input.name,
      input.observedOn,
      input.kind,
      input.halfDay ?? false,
      input.notes ?? null,
      input.createdBy,
    );
    const [row] = await this.prisma.$queryRawUnsafe<RawEntry[]>(
      `SELECT * FROM holiday_calendar_entries
       WHERE project_id = $1::uuid AND observed_on = $2::date AND name = $3`,
      input.projectId,
      input.observedOn,
      input.name,
    );
    if (!row) throw new BadRequestException('insert did not persist');
    return toEntry(row);
  }

  async list(input: {
    tenantId: string;
    projectId: string;
    fromDate?: string;
    toDate?: string;
  }): Promise<HolidayEntry[]> {
    const params: unknown[] = [input.tenantId, input.projectId];
    let dateFilter = '';
    if (input.fromDate) {
      params.push(input.fromDate);
      dateFilter += ` AND observed_on >= $${params.length}::date`;
    }
    if (input.toDate) {
      params.push(input.toDate);
      dateFilter += ` AND observed_on <= $${params.length}::date`;
    }
    const rows = await this.prisma.$queryRawUnsafe<RawEntry[]>(
      `SELECT * FROM holiday_calendar_entries
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid
         ${dateFilter}
       ORDER BY observed_on ASC`,
      ...params,
    );
    return rows.map(toEntry);
  }

  async deleteEntry(input: { tenantId: string; entryId: string }): Promise<void> {
    const result = await this.prisma.$executeRawUnsafe(
      `DELETE FROM holiday_calendar_entries WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      input.entryId,
      input.tenantId,
    );
    if (result === 0) throw new NotFoundException('entry not found');
  }

  // ---------- Hot-path read (used by other modules) -----------------------

  async isHoliday(projectId: string, isoDate: string): Promise<{
    isHoliday: boolean;
    halfDay: boolean;
    name: string | null;
  }> {
    type Row = { name: string; half_day: boolean };
    const [row] = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT name, half_day FROM holiday_calendar_entries
       WHERE project_id = $1::uuid AND observed_on = $2::date
       ORDER BY half_day ASC      -- full-day wins over half-day if both present
       LIMIT 1`,
      projectId,
      isoDate,
    );
    return {
      isHoliday: !!row,
      halfDay: row?.half_day ?? false,
      name: row?.name ?? null,
    };
  }

  // ---------- Country subscriptions ---------------------------------------

  async subscribeToCountry(input: {
    tenantId: string;
    projectId: string;
    countryCode: string;
  }): Promise<{ entriesMaterialized: number }> {
    const cc = input.countryCode.toUpperCase();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO project_holiday_subscriptions (project_id, country_code)
       VALUES ($1::uuid, $2)
       ON CONFLICT (project_id, country_code) DO NOTHING`,
      input.projectId,
      cc,
    );
    return this.materializeFromCatalog(input.tenantId, input.projectId, cc);
  }

  async unsubscribeFromCountry(input: {
    projectId: string;
    countryCode: string;
  }): Promise<void> {
    const cc = input.countryCode.toUpperCase();
    await this.prisma.$executeRawUnsafe(
      `DELETE FROM project_holiday_subscriptions
       WHERE project_id = $1::uuid AND country_code = $2`,
      input.projectId,
      cc,
    );
    // We DO NOT auto-remove already-materialized rows; a project that
    // unsubscribes may want to keep this year's entries while opting
    // out of next year. They can prune via deleteEntry().
  }

  async listSubscriptions(projectId: string): Promise<string[]> {
    type Row = { country_code: string };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT country_code FROM project_holiday_subscriptions
       WHERE project_id = $1::uuid ORDER BY country_code`,
      projectId,
    );
    return rows.map((r) => r.country_code);
  }

  // Worker entrypoint: walk every subscription, materialize missing rows.
  async syncAllSubscriptions(): Promise<{ projectsProcessed: number; rowsAdded: number }> {
    type Row = { project_id: string; country_code: string };
    const subs = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT s.project_id, s.country_code
       FROM project_holiday_subscriptions s`,
    );
    let rowsAdded = 0;
    const projectsSeen = new Set<string>();
    for (const sub of subs) {
      projectsSeen.add(sub.project_id);
      const [tenantRow] = await this.prisma.$queryRawUnsafe<{ tenant_id: string }[]>(
        `SELECT "tenantId" AS tenant_id FROM projects WHERE id = $1::uuid`,
        sub.project_id,
      );
      if (!tenantRow) continue;
      const { entriesMaterialized } = await this.materializeFromCatalog(
        tenantRow.tenant_id,
        sub.project_id,
        sub.country_code,
      );
      rowsAdded += entriesMaterialized;
    }
    return { projectsProcessed: projectsSeen.size, rowsAdded };
  }

  // ---------- Internals ---------------------------------------------------

  // INSERT … ON CONFLICT DO NOTHING — never overrides a hand-edited row.
  private async materializeFromCatalog(
    tenantId: string,
    projectId: string,
    countryCode: string,
  ): Promise<{ entriesMaterialized: number }> {
    const inserted = await this.prisma.$executeRawUnsafe(
      `INSERT INTO holiday_calendar_entries
         (tenant_id, project_id, name, observed_on, kind, source)
       SELECT $1::uuid, $2::uuid, c.name, c.observed_on,
              CASE WHEN c.is_observed_shift THEN 'OBSERVED' ELSE 'PUBLIC' END,
              c.country_code
       FROM public_holiday_catalog c
       WHERE c.country_code = $3
         AND c.observed_on >= CURRENT_DATE
         AND c.observed_on < CURRENT_DATE + INTERVAL '2 years'
       ON CONFLICT (project_id, observed_on, name) DO NOTHING`,
      tenantId,
      projectId,
      countryCode,
    );
    return { entriesMaterialized: inserted };
  }
}

// ---------- Row mapping ----------------------------------------------------

interface RawEntry {
  id: string;
  tenant_id: string;
  project_id: string;
  name: string;
  observed_on: Date;
  kind: HolidayKind;
  source: string;
  half_day: boolean;
  notes: string | null;
  created_at: Date;
  created_by: string | null;
}

function toEntry(r: RawEntry): HolidayEntry {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    projectId: r.project_id,
    name: r.name,
    observedOn: r.observed_on.toISOString().slice(0, 10),
    kind: r.kind,
    source: r.source,
    halfDay: r.half_day,
    notes: r.notes,
    createdAt: r.created_at.toISOString(),
    createdBy: r.created_by,
  };
}
