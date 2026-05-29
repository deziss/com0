// Out-of-office auto-responder.
//
// Different from the AI agent (which answers anything) and quiet-hours
// (which gates outbound sends). This is the "we're closed, here's the
// canned reply" surface that fires on inbound when:
//   • the current time is outside the configured business hours, OR
//   • today is on the project's holiday calendar.
//
// One config per (tenant, project, channel). The inbound pipeline calls
// `shouldRespond()` after delivery is recorded; if it returns a body we
// enqueue it as a normal outbound message and log to `out_of_office_sends`
// for dedupe.
//
// Dedupe: don't reply to the same conversation more than once per
// `dedupe_window_minutes` (default 24h) — a customer with five rapid-
// fire messages gets one OOO ack, the rest queue for a human.

import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export interface BusinessHoursWindow {
  start: string;        // "09:00"
  end: string;          // "17:30"
}

export interface BusinessHours {
  // ISO weekday: mon/tue/wed/thu/fri/sat/sun.
  [day: string]: BusinessHoursWindow[];
}

export interface OutOfOfficeConfig {
  id: string;
  tenantId: string;
  projectId: string;
  channel: string;
  enabled: boolean;
  businessHoursJson: BusinessHours;
  timezone: string;
  templateId: string | null;
  plainBody: string;
  holidayTemplateId: string | null;
  holidayPlainBody: string;
  dedupeWindowMinutes: number;
  createdAt: string;
  updatedAt: string;
}

export type OooReason = 'OUTSIDE_HOURS' | 'HOLIDAY';

export interface OooEvaluation {
  shouldRespond: boolean;
  reason: OooReason | null;
  body: string | null;
  templateId: string | null;
  configId: string | null;
}

@Injectable()
export class OutOfOfficeService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- CRUD --------------------------------------------------------

  async upsertConfig(input: {
    tenantId: string;
    projectId: string;
    channel: string;
    enabled?: boolean;
    businessHoursJson?: BusinessHours;
    timezone?: string;
    templateId?: string;
    plainBody?: string;
    holidayTemplateId?: string;
    holidayPlainBody?: string;
    dedupeWindowMinutes?: number;
  }): Promise<OutOfOfficeConfig> {
    validateHours(input.businessHoursJson);
    const [existing] = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM out_of_office_configs
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid AND channel = $3`,
      input.tenantId,
      input.projectId,
      input.channel,
    );
    const id = existing?.id ?? crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO out_of_office_configs
         (id, tenant_id, project_id, channel, enabled, business_hours_json,
          timezone, template_id, plain_body, holiday_template_id,
          holiday_plain_body, dedupe_window_minutes, updated_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, COALESCE($5, TRUE),
               COALESCE($6::jsonb, '{}'::jsonb),
               COALESCE($7, 'UTC'),
               $8::uuid, COALESCE($9, 'Thanks for your message — we''re currently out of office and will reply on the next business day.'),
               $10::uuid, COALESCE($11, 'Thanks for reaching out — we''re closed today for a holiday. We''ll respond on our next business day.'),
               COALESCE($12, 1440), now())
       ON CONFLICT (tenant_id, project_id, channel) DO UPDATE SET
         enabled = EXCLUDED.enabled,
         business_hours_json = EXCLUDED.business_hours_json,
         timezone = EXCLUDED.timezone,
         template_id = EXCLUDED.template_id,
         plain_body = EXCLUDED.plain_body,
         holiday_template_id = EXCLUDED.holiday_template_id,
         holiday_plain_body = EXCLUDED.holiday_plain_body,
         dedupe_window_minutes = EXCLUDED.dedupe_window_minutes,
         updated_at = now()`,
      id,
      input.tenantId,
      input.projectId,
      input.channel,
      input.enabled,
      input.businessHoursJson ? JSON.stringify(input.businessHoursJson) : null,
      input.timezone,
      input.templateId ?? null,
      input.plainBody,
      input.holidayTemplateId ?? null,
      input.holidayPlainBody,
      input.dedupeWindowMinutes,
    );
    const [row] = await this.prisma.$queryRawUnsafe<RawConfig[]>(
      `SELECT * FROM out_of_office_configs
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid AND channel = $3`,
      input.tenantId,
      input.projectId,
      input.channel,
    );
    return toConfig(row);
  }

  async listForProject(input: {
    tenantId: string;
    projectId: string;
  }): Promise<OutOfOfficeConfig[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawConfig[]>(
      `SELECT * FROM out_of_office_configs
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid
       ORDER BY channel`,
      input.tenantId,
      input.projectId,
    );
    return rows.map(toConfig);
  }

  async deleteConfig(input: { tenantId: string; configId: string }): Promise<void> {
    const result = await this.prisma.$executeRawUnsafe(
      `DELETE FROM out_of_office_configs
       WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      input.configId,
      input.tenantId,
    );
    if (result === 0) throw new NotFoundException('config not found');
  }

  // ---------- Evaluation -------------------------------------------------

  async evaluate(input: {
    tenantId: string;
    projectId: string;
    channel: string;
    conversationId: string;
    now?: Date;
  }): Promise<OooEvaluation> {
    const config = await this.activeConfig(input.tenantId, input.projectId, input.channel);
    if (!config) return noResponse();
    if (!config.enabled) return noResponse();

    // Holiday check first — holiday templates win over outside-hours.
    const today = formatDateInTz(input.now ?? new Date(), config.timezone);
    const isHoliday = await this.isHoliday(input.projectId, today);

    let reason: OooReason | null = null;
    let body: string | null = null;
    let templateId: string | null = null;
    if (isHoliday) {
      reason = 'HOLIDAY';
      body = config.holidayPlainBody;
      templateId = config.holidayTemplateId;
    } else if (!withinBusinessHours(config, input.now ?? new Date())) {
      reason = 'OUTSIDE_HOURS';
      body = config.plainBody;
      templateId = config.templateId;
    }
    if (!reason) return noResponse();

    // Dedupe: did we already respond for this conversation recently?
    const dedupeCutoff = new Date(
      Date.now() - config.dedupeWindowMinutes * 60_000,
    );
    type Dup = { id: string };
    const [dup] = await this.prisma.$queryRawUnsafe<Dup[]>(
      `SELECT id FROM out_of_office_sends
       WHERE config_id = $1::uuid AND conversation_id = $2::uuid AND sent_at >= $3
       LIMIT 1`,
      config.id,
      input.conversationId,
      dedupeCutoff,
    );
    if (dup) return noResponse();

    return {
      shouldRespond: true,
      reason,
      body,
      templateId,
      configId: config.id,
    };
  }

  async recordSend(input: {
    configId: string;
    conversationId: string;
    reason: OooReason;
    messageId?: string;
  }): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO out_of_office_sends (config_id, conversation_id, reason, message_id)
       VALUES ($1::uuid, $2::uuid, $3, $4::uuid)`,
      input.configId,
      input.conversationId,
      input.reason,
      input.messageId ?? null,
    );
  }

  // ---------- Internals ---------------------------------------------------

  private async activeConfig(
    tenantId: string,
    projectId: string,
    channel: string,
  ): Promise<OutOfOfficeConfig | null> {
    // Try specific-channel first; fall back to wildcard '*'.
    const rows = await this.prisma.$queryRawUnsafe<RawConfig[]>(
      `SELECT * FROM out_of_office_configs
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid
         AND channel IN ($3, '*')
       ORDER BY (channel = $3) DESC
       LIMIT 1`,
      tenantId,
      projectId,
      channel,
    );
    return rows[0] ? toConfig(rows[0]) : null;
  }

  private async isHoliday(projectId: string, isoDate: string): Promise<boolean> {
    // The holiday calendar module owns the table; query opportunistically
    // to avoid a circular import.
    type Row = { id: string };
    const rows = await this.prisma
      .$queryRawUnsafe<Row[]>(
        `SELECT id FROM holiday_calendar_entries
         WHERE project_id = $1::uuid AND observed_on = $2::date
         LIMIT 1`,
        projectId,
        isoDate,
      )
      .catch(() => [] as Row[]);
    return rows.length > 0;
  }
}

// ---------- Pure helpers ---------------------------------------------------

function noResponse(): OooEvaluation {
  return { shouldRespond: false, reason: null, body: null, templateId: null, configId: null };
}

function withinBusinessHours(config: OutOfOfficeConfig, now: Date): boolean {
  const tz = config.timezone;
  const day = formatWeekdayInTz(now, tz);              // 'mon' ... 'sun'
  const hhmm = formatHHmmInTz(now, tz);                // '14:32'
  const windows = config.businessHoursJson[day] ?? [];
  for (const w of windows) {
    if (hhmm >= w.start && hhmm < w.end) return true;
  }
  return false;
}

function formatDateInTz(d: Date, tz: string): string {
  // YYYY-MM-DD in the target timezone via Intl.
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
  return parts;                                       // en-CA returns YYYY-MM-DD
}

function formatHHmmInTz(d: Date, tz: string): string {
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  return formatter.format(d);
}

const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
function formatWeekdayInTz(d: Date, tz: string): string {
  // Use the en-US locale's weekday short and map.
  const short = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short' }).format(d);
  const m: Record<string, string> = {
    Sun: 'sun', Mon: 'mon', Tue: 'tue', Wed: 'wed', Thu: 'thu', Fri: 'fri', Sat: 'sat',
  };
  return m[short] ?? WEEKDAYS[d.getUTCDay()];
}

function validateHours(hours?: BusinessHours): void {
  if (!hours) return;
  for (const [day, windows] of Object.entries(hours)) {
    if (!WEEKDAYS.includes(day)) {
      throw new BadRequestException(`unknown weekday key "${day}"`);
    }
    for (const w of windows) {
      if (!/^\d{2}:\d{2}$/.test(w.start) || !/^\d{2}:\d{2}$/.test(w.end)) {
        throw new BadRequestException(`invalid time "${w.start}/${w.end}" for ${day}`);
      }
      if (w.end <= w.start) {
        throw new BadRequestException(`end must be after start (${day} ${w.start}-${w.end})`);
      }
    }
  }
}

// ---------- Row mapping ----------------------------------------------------

interface RawConfig {
  id: string;
  tenant_id: string;
  project_id: string;
  channel: string;
  enabled: boolean;
  business_hours_json: BusinessHours;
  timezone: string;
  template_id: string | null;
  plain_body: string;
  holiday_template_id: string | null;
  holiday_plain_body: string;
  dedupe_window_minutes: number;
  created_at: Date;
  updated_at: Date;
}

function toConfig(r: RawConfig): OutOfOfficeConfig {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    projectId: r.project_id,
    channel: r.channel,
    enabled: r.enabled,
    businessHoursJson: r.business_hours_json,
    timezone: r.timezone,
    templateId: r.template_id,
    plainBody: r.plain_body,
    holidayTemplateId: r.holiday_template_id,
    holidayPlainBody: r.holiday_plain_body,
    dedupeWindowMinutes: r.dedupe_window_minutes,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}
