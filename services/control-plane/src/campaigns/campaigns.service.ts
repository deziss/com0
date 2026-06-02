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
    if (Object.keys(patch).length === 0) return campaign;
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `UPDATE campaigns SET
         name = CASE WHEN $3::boolean THEN $4 ELSE name END,
         description = CASE WHEN $5::boolean THEN $6 ELSE description END,
         channel = CASE WHEN $7::boolean THEN $8 ELSE channel END,
         segment_id = CASE WHEN $9::boolean THEN $10::uuid ELSE segment_id END,
         template_id = CASE WHEN $11::boolean THEN $12::uuid ELSE template_id END,
         experiment_id = CASE WHEN $13::boolean THEN $14::uuid ELSE experiment_id END,
         scheduled_at = CASE WHEN $15::boolean THEN $16::timestamptz ELSE scheduled_at END,
         budget_cents = CASE WHEN $17::boolean THEN $18::int ELSE budget_cents END,
         rate_per_minute = CASE WHEN $19::boolean THEN $20::int ELSE rate_per_minute END,
         timezone = CASE WHEN $21::boolean THEN $22 ELSE timezone END,
         audience_filter = CASE WHEN $23::boolean THEN $24::jsonb ELSE audience_filter END,
         cascade_channels = CASE WHEN $25::boolean THEN $26::text[] ELSE cascade_channels END,
         updated_at = now()
       WHERE id = $1::uuid AND tenant_id = $2::uuid RETURNING *`,
      id, tenantId,
      'name' in patch, patch.name ?? null,
      'description' in patch, patch.description ?? null,
      'channel' in patch, patch.channel ?? null,
      'segmentId' in patch, patch.segmentId ?? null,
      'templateId' in patch, patch.templateId ?? null,
      'experimentId' in patch, patch.experimentId ?? null,
      'scheduledAt' in patch, patch.scheduledAt ?? null,
      'budgetCents' in patch, patch.budgetCents ?? null,
      'ratePerMinute' in patch, patch.ratePerMinute ?? null,
      'timezone' in patch, patch.timezone ?? null,
      'audienceFilter' in patch, patch.audienceFilter ? JSON.stringify(patch.audienceFilter) : null,
      'cascadeChannels' in patch, patch.cascadeChannels ?? null,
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
    const setStarted = to === 'RUNNING' && !campaign['started_at'];
    const setCompleted = ['COMPLETED', 'CANCELLED', 'FAILED'].includes(to);
    
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `UPDATE campaigns SET
         status = $1,
         updated_at = now(),
         started_at = CASE WHEN $4::boolean THEN now() ELSE started_at END,
         completed_at = CASE WHEN $5::boolean THEN now() ELSE completed_at END
       WHERE id = $2::uuid AND tenant_id = $3::uuid RETURNING *`,
      to, id, tenantId, setStarted, setCompleted,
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
      await this.prisma.$transaction(
        slice.map((m) =>
          this.prisma.$executeRawUnsafe(
            `INSERT INTO campaign_messages (campaign_id, contact_id, channel)
             VALUES ($1::uuid, $2::uuid, $3)
             ON CONFLICT DO NOTHING`,
            campaignId, m.contactId, m.channel
          )
        )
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
    if (['SENT', 'DELIVERED', 'FAILED'].includes(status)) {
      await this.prisma.$executeRawUnsafe(
        `UPDATE campaigns SET
           messages_sent = CASE WHEN $2 = 'SENT' THEN messages_sent + 1 ELSE messages_sent END,
           messages_delivered = CASE WHEN $2 = 'DELIVERED' THEN messages_delivered + 1 ELSE messages_delivered END,
           messages_failed = CASE WHEN $2 = 'FAILED' THEN messages_failed + 1 ELSE messages_failed END,
           updated_at = now()
         WHERE id = $1::uuid`,
         campaignId, status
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
    return this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT cm.* FROM campaign_messages cm
       JOIN campaigns c ON c.id = cm.campaign_id
       WHERE cm.campaign_id = $1::uuid AND c.tenant_id = $2::uuid
         AND ($4::text IS NULL OR cm.status = $4)
       ORDER BY cm.queued_at DESC LIMIT $3`,
      campaignId, tenantId, limit, status ?? null,
    );
  }

  // ---------- Stats counter updates (called by analytics worker) -----------

  async incrementStats(campaignId: string, field: 'opens' | 'clicks' | 'unsubscribes' | 'conversions', delta = 1) {
    if (!['opens', 'clicks', 'unsubscribes', 'conversions'].includes(field)) {
      return; // Invalid field, ignore the update to prevent syntax errors and SQL injection
    }
    await this.prisma.$executeRawUnsafe(
      `UPDATE campaigns SET
         opens = CASE WHEN $2 = 'opens' THEN opens + $3::int ELSE opens END,
         clicks = CASE WHEN $2 = 'clicks' THEN clicks + $3::int ELSE clicks END,
         unsubscribes = CASE WHEN $2 = 'unsubscribes' THEN unsubscribes + $3::int ELSE unsubscribes END,
         conversions = CASE WHEN $2 = 'conversions' THEN conversions + $3::int ELSE conversions END,
         updated_at = now()
       WHERE id = $1::uuid`,
      campaignId, field, delta,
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
