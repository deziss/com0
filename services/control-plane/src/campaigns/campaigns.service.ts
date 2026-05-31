import {
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  forwardRef,
} from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';
import { MessageService } from '../messaging/message.service.js';

export type CampaignStatus =
  | 'DRAFT'
  | 'SCHEDULED'
  | 'RUNNING'
  | 'PAUSED'
  | 'COMPLETED'
  | 'CANCELLED'
  | 'FAILED';

interface CreateCampaignInput {
  tenantId: string;
  projectId: string;
  name: string;
  description?: string;
  channel: string;
  cascadeChannels?: string[];
  segmentId?: string;
  audienceFilter?: Record<string, unknown>;
  templateId?: string;
  experimentId?: string;
  scheduledAt?: string;
  budgetCents?: number;
  ratePerMinute?: number;
  timezone?: string;
  createdBy?: string;
}

interface Row { [key: string]: unknown }

const ALLOWED_TRANSITIONS: Record<CampaignStatus, CampaignStatus[]> = {
  DRAFT:      ['SCHEDULED', 'RUNNING', 'CANCELLED'],
  SCHEDULED:  ['RUNNING', 'CANCELLED'],
  RUNNING:    ['PAUSED', 'COMPLETED', 'CANCELLED', 'FAILED'],
  PAUSED:     ['RUNNING', 'CANCELLED'],
  COMPLETED:  [],
  CANCELLED:  [],
  FAILED:     ['RUNNING'],
};

@Injectable()
export class CampaignsService {
  private readonly log = new Logger(CampaignsService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(forwardRef(() => MessageService))
    private readonly messages: MessageService,
  ) {}

  // ---------- CRUD ---------------------------------------------------------

  listCampaigns(tenantId: string, projectId: string, status?: CampaignStatus) {
    if (status) {
      return this.prisma.$queryRawUnsafe<Row[]>(
        `SELECT * FROM campaigns WHERE tenant_id = $1 AND project_id = $2 AND status = $3
         ORDER BY created_at DESC`,
        tenantId, projectId, status,
      );
    }
    return this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM campaigns WHERE tenant_id = $1 AND project_id = $2
       ORDER BY created_at DESC`,
      tenantId, projectId,
    );
  }

  async getCampaign(tenantId: string, id: string) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM campaigns WHERE id = $1 AND tenant_id = $2`,
      id, tenantId,
    );
    if (!rows.length) throw new NotFoundException('Campaign not found');
    return rows[0];
  }

  async createCampaign(input: CreateCampaignInput) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `INSERT INTO campaigns
         (tenant_id, project_id, name, description, channel, cascade_channels,
          segment_id, audience_filter, template_id, experiment_id,
          scheduled_at, budget_cents, rate_per_minute, timezone, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
       RETURNING *`,
      input.tenantId,
      input.projectId,
      input.name,
      input.description ?? null,
      input.channel,
      input.cascadeChannels ?? [],
      input.segmentId ?? null,
      input.audienceFilter ? JSON.stringify(input.audienceFilter) : null,
      input.templateId ?? null,
      input.experimentId ?? null,
      input.scheduledAt ?? null,
      input.budgetCents ?? null,
      input.ratePerMinute ?? null,
      input.timezone ?? 'UTC',
      input.createdBy ?? null,
    );
    return rows[0];
  }

  async updateCampaign(id: string, tenantId: string, patch: Partial<CreateCampaignInput>) {
    const campaign = await this.getCampaign(tenantId, id);
    if (!['DRAFT', 'SCHEDULED'].includes(campaign['status'] as string)) {
      throw new BadRequestException('Only DRAFT or SCHEDULED campaigns can be edited');
    }
    const sets: string[] = [];
    const params: unknown[] = [id, tenantId];
    let i = 3;
    const map: Record<string, string> = {
      name: 'name', description: 'description', channel: 'channel',
      segmentId: 'segment_id', templateId: 'template_id',
      experimentId: 'experiment_id', scheduledAt: 'scheduled_at',
      budgetCents: 'budget_cents', ratePerMinute: 'rate_per_minute',
      timezone: 'timezone',
    };
    for (const [key, col] of Object.entries(map)) {
      if (key in patch) {
        sets.push(`${col} = $${i++}`);
        params.push((patch as Record<string, unknown>)[key]);
      }
    }
    if ('audienceFilter' in patch) {
      sets.push(`audience_filter = $${i++}`);
      params.push(patch.audienceFilter ? JSON.stringify(patch.audienceFilter) : null);
    }
    if ('cascadeChannels' in patch) {
      sets.push(`cascade_channels = $${i++}`);
      params.push(patch.cascadeChannels);
    }
    if (!sets.length) return campaign;
    sets.push('updated_at = now()');
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `UPDATE campaigns SET ${sets.join(', ')} WHERE id = $1 AND tenant_id = $2 RETURNING *`,
      ...params,
    );
    return rows[0];
  }

  // ---------- Status transitions -------------------------------------------

  async transition(tenantId: string, id: string, to: CampaignStatus) {
    const campaign = await this.getCampaign(tenantId, id);
    const from = campaign['status'] as CampaignStatus;
    if (!ALLOWED_TRANSITIONS[from].includes(to)) {
      throw new BadRequestException(`Cannot transition campaign from ${from} to ${to}`);
    }
    const extra: string[] = [];
    if (to === 'RUNNING' && !campaign['started_at']) extra.push('started_at = now()');
    if (['COMPLETED', 'CANCELLED', 'FAILED'].includes(to)) extra.push('completed_at = now()');
    const extraSql = extra.length ? ', ' + extra.join(', ') : '';
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `UPDATE campaigns SET status = $1, updated_at = now() ${extraSql}
       WHERE id = $2 AND tenant_id = $3 RETURNING *`,
      to, id, tenantId,
    );
    return rows[0];
  }

  // ---------- Messages (expansion worker) ----------------------------------

  async bulkQueueMessages(campaignId: string, messages: Array<{
    contactId: string;
    channel: string;
  }>) {
    if (!messages.length) return { queued: 0 };
    const chunk = 500;
    let queued = 0;
    for (let i = 0; i < messages.length; i += chunk) {
      const slice = messages.slice(i, i + chunk);
      const values = slice.map((_, j) => `($1, $${j * 2 + 2}, $${j * 2 + 3})`).join(', ');
      const params: unknown[] = [campaignId];
      for (const m of slice) { params.push(m.contactId, m.channel); }
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO campaign_messages (campaign_id, contact_id, channel)
         VALUES ${values}
         ON CONFLICT DO NOTHING`,
        ...params,
      );
      queued += slice.length;
    }
    await this.prisma.$executeRawUnsafe(
      `UPDATE campaigns SET messages_queued = messages_queued + $1,
         total_recipients = total_recipients + $1, updated_at = now()
       WHERE id = $2`,
      queued, campaignId,
    );
    return { queued };
  }

  // Drain PENDING campaign_messages for a campaign and ship them
  // through MessageService.enqueue. The dispatcher's normal status
  // updates flow back through updateMessageStatus() so campaign counters
  // converge. Returns counts so the caller (campaign worker / manual
  // launch endpoint) can decide whether to schedule another batch.
  async launchPending(
    campaignId: string,
    tenantId: string,
    batchSize = 100,
  ): Promise<{ enqueued: number; failed: number; remaining: boolean }> {
    type Row = {
      contact_id: string;
      channel: string;
      project_id: string;
      template_id: string | null;
      email: string | null;
      phone_e164: string | null;
      whatsapp_e164: string | null;
    };
    // Pull PENDING campaign_messages with the campaign + contact data
    // we need to call MessageService.enqueue in one shot.
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT cm.contact_id,
              cm.channel,
              c.project_id,
              c.template_id,
              ct.email,
              ct.phone_e164,
              ct.whatsapp_e164
         FROM campaign_messages cm
         JOIN campaigns c ON c.id = cm.campaign_id AND c.tenant_id = $2::uuid
         JOIN contacts  ct ON ct.id = cm.contact_id AND ct.deleted_at IS NULL
        WHERE cm.campaign_id = $1::uuid AND cm.status = 'PENDING'
        ORDER BY cm.queued_at ASC
        LIMIT $3
        FOR UPDATE OF cm SKIP LOCKED`,
      campaignId, tenantId, batchSize,
    );
    let enqueued = 0;
    let failed = 0;
    for (const r of rows) {
      const to = resolveRecipient(r.channel, r);
      if (!to) {
        // Missing identifier for this channel — flip to FAILED so the
        // campaign stats reflect it and a retry of the batch won't pick
        // the same row up again.
        await this.prisma.$executeRawUnsafe(
          `UPDATE campaign_messages
              SET status = 'FAILED', sent_at = now()
            WHERE campaign_id = $1::uuid AND contact_id = $2::uuid`,
          campaignId, r.contact_id,
        );
        failed++;
        continue;
      }
      try {
        const msg = await this.messages.enqueue({
          tenantId,
          projectId: r.project_id,
          channel: r.channel,
          to,
          contactId: r.contact_id,
          templateId: r.template_id ?? undefined,
          metadata: { campaignId },
        });
        await this.prisma.$executeRawUnsafe(
          `UPDATE campaign_messages
              SET status = 'SENDING', message_id = $3::uuid, sent_at = now()
            WHERE campaign_id = $1::uuid AND contact_id = $2::uuid`,
          campaignId, r.contact_id, msg.id,
        );
        enqueued++;
      } catch (err) {
        this.log.warn(`launchPending enqueue ${r.contact_id}: ${(err as Error).message}`);
        await this.prisma.$executeRawUnsafe(
          `UPDATE campaign_messages
              SET status = 'FAILED', sent_at = now()
            WHERE campaign_id = $1::uuid AND contact_id = $2::uuid`,
          campaignId, r.contact_id,
        );
        failed++;
      }
    }
    return { enqueued, failed, remaining: rows.length === batchSize };
  }

  async updateMessageStatus(campaignId: string, contactId: string, status: string, messageId?: string) {
    const col = {
      SENT: 'messages_sent', DELIVERED: 'messages_delivered',
      FAILED: 'messages_failed',
    }[status];
    if (col) {
      await this.prisma.$executeRawUnsafe(
        `UPDATE campaigns SET ${col} = ${col} + 1, updated_at = now() WHERE id = $1`,
        campaignId,
      );
    }
    await this.prisma.$executeRawUnsafe(
      `UPDATE campaign_messages
       SET status = $1, message_id = COALESCE($2::uuid, message_id), sent_at = CASE WHEN $1 = 'SENT' THEN now() ELSE sent_at END
       WHERE campaign_id = $3 AND contact_id = $4`,
      status, messageId ?? null, campaignId, contactId,
    );
  }

  listCampaignMessages(campaignId: string, tenantId: string, status?: string, limit = 100) {
    const statusFilter = status ? `AND cm.status = '${status.replace(/'/g, "''")}'` : '';
    return this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT cm.* FROM campaign_messages cm
       JOIN campaigns c ON c.id = cm.campaign_id
       WHERE cm.campaign_id = $1 AND c.tenant_id = $2 ${statusFilter}
       ORDER BY cm.queued_at DESC LIMIT $3`,
      campaignId, tenantId, limit,
    );
  }

  // ---------- Stats counter updates (called by analytics worker) -----------

  async incrementStats(campaignId: string, field: 'opens' | 'clicks' | 'unsubscribes' | 'conversions', delta = 1) {
    await this.prisma.$executeRawUnsafe(
      `UPDATE campaigns SET ${field} = ${field} + $1, updated_at = now() WHERE id = $2`,
      delta, campaignId,
    );
  }
}

// Channel → contact-identifier column. Email and SMS are obvious; WhatsApp
// prefers whatsapp_e164 but falls back to phone_e164 since Meta accepts
// the same number for both surfaces.
function resolveRecipient(
  channel: string,
  row: { email: string | null; phone_e164: string | null; whatsapp_e164: string | null },
): string | null {
  const c = channel.toUpperCase();
  if (c === 'EMAIL') return row.email;
  if (c === 'SMS' || c === 'VOICE' || c === 'RCS') return row.phone_e164;
  if (c === 'WHATSAPP') return row.whatsapp_e164 ?? row.phone_e164;
  return null;
}
