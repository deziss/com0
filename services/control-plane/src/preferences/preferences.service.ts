import { BadRequestException, Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';
import { Audit } from '../audit/audit.interceptor.js';

interface PrefRow {
  id: string;
  tenant_id: string;
  project_id: string;
  contact_id: string;
  channel: string;
  opted_in: boolean;
  frequency_cap_day: number | null;
  quiet_start: string | null;
  quiet_end: string | null;
  timezone: string | null;
  opted_in_at: Date | null;
  opted_out_at: Date | null;
  source: string | null;
  metadata_json: unknown;
  updated_at: Date;
}

interface TokenRow {
  id: string;
  tenant_id: string;
  project_id: string;
  contact_id: string;
  token: string;
  expires_at: Date;
  used_at: Date | null;
  created_at: Date;
}

const VALID_CHANNELS = ['EMAIL', 'SMS', 'WHATSAPP', 'PUSH', 'VOICE', 'RCS', 'IN_APP'];

@Injectable()
export class PreferencesService {
  constructor(private readonly prisma: PrismaService) {}

  @Audit('preferences.upsert', { resourceType: 'ContactChannelPreference' })
  async upsert(
    tenantId: string,
    projectId: string,
    contactId: string,
    channel: string,
    dto: {
      optedIn: boolean;
      frequencyCapDay?: number | null;
      quietStart?: string | null;
      quietEnd?: string | null;
      timezone?: string | null;
      source?: string;
      metadata?: Record<string, unknown>;
    },
  ) {
    if (!VALID_CHANNELS.includes(channel)) {
      throw new BadRequestException(`invalid channel: ${channel}`);
    }
    const [row] = await this.prisma.$queryRawUnsafe<PrefRow[]>(
      `INSERT INTO contact_channel_preferences
         (tenant_id, project_id, contact_id, channel, opted_in,
          frequency_cap_day, quiet_start, quiet_end, timezone,
          opted_in_at, opted_out_at, source, metadata_json)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,
               CASE WHEN $5 THEN now() ELSE NULL END,
               CASE WHEN NOT $5 THEN now() ELSE NULL END,
               $10,$11)
       ON CONFLICT (tenant_id, project_id, contact_id, channel)
       DO UPDATE SET
         opted_in          = EXCLUDED.opted_in,
         frequency_cap_day = COALESCE($6, contact_channel_preferences.frequency_cap_day),
         quiet_start       = COALESCE($7, contact_channel_preferences.quiet_start),
         quiet_end         = COALESCE($8, contact_channel_preferences.quiet_end),
         timezone          = COALESCE($9, contact_channel_preferences.timezone),
         opted_in_at       = CASE
           WHEN EXCLUDED.opted_in AND NOT contact_channel_preferences.opted_in
           THEN now()
           ELSE contact_channel_preferences.opted_in_at
           END,
         opted_out_at      = CASE
           WHEN NOT EXCLUDED.opted_in AND contact_channel_preferences.opted_in
           THEN now()
           ELSE contact_channel_preferences.opted_out_at
           END,
         source     = COALESCE(EXCLUDED.source, contact_channel_preferences.source),
         updated_at = now()
       RETURNING *`,
      tenantId,
      projectId,
      contactId,
      channel,
      dto.optedIn,
      dto.frequencyCapDay ?? null,
      dto.quietStart ?? null,
      dto.quietEnd ?? null,
      dto.timezone ?? null,
      dto.source ?? 'api',
      dto.metadata ? JSON.stringify(dto.metadata) : null,
    );
    return row;
  }

  getAll(tenantId: string, projectId: string, contactId: string) {
    return this.prisma.$queryRawUnsafe<PrefRow[]>(
      `SELECT * FROM contact_channel_preferences
       WHERE tenant_id = $1 AND project_id = $2 AND contact_id = $3
       ORDER BY channel`,
      tenantId,
      projectId,
      contactId,
    );
  }

  async getChannel(
    tenantId: string,
    projectId: string,
    contactId: string,
    channel: string,
  ) {
    const [row] = await this.prisma.$queryRawUnsafe<PrefRow[]>(
      `SELECT * FROM contact_channel_preferences
       WHERE tenant_id = $1 AND project_id = $2 AND contact_id = $3 AND channel = $4`,
      tenantId,
      projectId,
      contactId,
      channel,
    );
    return row ?? null;
  }

  async isOptedIn(
    tenantId: string,
    projectId: string,
    contactId: string,
    channel: string,
  ): Promise<boolean> {
    const [row] = await this.prisma.$queryRawUnsafe<{ opted_in: boolean }[]>(
      `SELECT opted_in FROM contact_channel_preferences
       WHERE tenant_id = $1 AND project_id = $2
         AND contact_id = $3 AND channel = $4`,
      tenantId,
      projectId,
      contactId,
      channel,
    );
    // Absent row = opted in by default (can be overridden per-project)
    return row?.opted_in ?? true;
  }

  async bulkOptOut(
    tenantId: string,
    projectId: string,
    contactId: string,
    channels: string[],
    source = 'api',
  ) {
    if (!channels.length) return;
    for (const ch of channels) {
      await this.upsert(tenantId, projectId, contactId, ch, {
        optedIn: false,
        source,
      });
    }
  }

  async bulkOptIn(
    tenantId: string,
    projectId: string,
    contactId: string,
    channels: string[],
    source = 'api',
  ) {
    if (!channels.length) return;
    for (const ch of channels) {
      await this.upsert(tenantId, projectId, contactId, ch, {
        optedIn: true,
        source,
      });
    }
  }

  async generatePageToken(
    tenantId: string,
    projectId: string,
    contactId: string,
    ttlDays = 7,
  ) {
    const token = randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + ttlDays * 86_400_000);
    const [row] = await this.prisma.$queryRawUnsafe<TokenRow[]>(
      `INSERT INTO preference_page_tokens
         (tenant_id, project_id, contact_id, token, expires_at)
       VALUES ($1,$2,$3,$4,$5)
       RETURNING *`,
      tenantId,
      projectId,
      contactId,
      token,
      expiresAt,
    );
    return row;
  }

  async consumePageToken(token: string) {
    const [row] = await this.prisma.$queryRawUnsafe<TokenRow[]>(
      `UPDATE preference_page_tokens
       SET used_at = now()
       WHERE token = $1 AND used_at IS NULL AND expires_at > now()
       RETURNING *`,
      token,
    );
    if (!row) throw new BadRequestException('invalid or expired token');
    return row;
  }

  async preferenceStats(tenantId: string, projectId: string) {
    return this.prisma.$queryRawUnsafe<
      Array<{ channel: string; opted_in: bigint; opted_out: bigint; total: bigint }>
    >(
      `SELECT channel,
              SUM(CASE WHEN opted_in THEN 1 ELSE 0 END)::bigint     AS opted_in,
              SUM(CASE WHEN NOT opted_in THEN 1 ELSE 0 END)::bigint AS opted_out,
              COUNT(*)::bigint                                        AS total
       FROM   contact_channel_preferences
       WHERE  tenant_id = $1 AND project_id = $2
       GROUP  BY channel
       ORDER  BY channel`,
      tenantId,
      projectId,
    );
  }

  async sweepExpiredTokens(limit = 500) {
    const rows = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `DELETE FROM preference_page_tokens
       WHERE id IN (
         SELECT id FROM preference_page_tokens
         WHERE expires_at < now() AND used_at IS NULL
         LIMIT $1
       )
       RETURNING id`,
      limit,
    );
    return rows.length;
  }
}
