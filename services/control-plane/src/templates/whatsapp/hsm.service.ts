// WhatsApp HSM (Highly Structured Message) approval flow.
//
// Three states from Meta's perspective:
//
//   PENDING    — submitted, awaiting Meta review (24h–7 days, usually <2h)
//   APPROVED   — usable for outbound HSM sends
//   REJECTED   — Meta declined; review reason then resubmit a new version
//
// Storage: submission state is tracked in the `whatsapp_templates` table,
// which is the authoritative record for (waba_id, name, language) tuples.
// `message_templates` is the operator-facing template record; `whatsapp_templates`
// is the Meta-facing approval record. The two are linked by the WA variant
// name stored inside `variants_json.WHATSAPP.template.name`.

import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../common/prisma.service.js';

interface MetaTemplateComponent {
  type: string;
  format?: string;
  text?: string;
  example?: Record<string, unknown>;
  buttons?: Array<Record<string, unknown>>;
}

interface MetaSubmitBody {
  name: string;
  language: string;
  category: 'AUTHENTICATION' | 'MARKETING' | 'UTILITY';
  components: MetaTemplateComponent[];
}

interface MetaSubmitResp {
  id: string;
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  category?: string;
}

interface MetaStatusResp {
  id: string;
  status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'IN_APPEAL' | 'PAUSED' | 'DISABLED';
  rejected_reason?: string;
}

interface TplRow {
  id: string;
  category: string | null;
  active_version_id: string | null;
  version_id: string | null;
  variants_json: unknown;
}

interface WaTplRow {
  id: string;
  meta_template_id: string | null;
  status: string;
}

@Injectable()
export class WhatsAppHSMService {
  private readonly log = new Logger(WhatsAppHSMService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly cfg: ConfigService,
  ) {}

  async submit(tenantId: string, projectId: string, templateId: string) {
    const [row] = await this.prisma.$queryRawUnsafe<TplRow[]>(
      `SELECT mt.id, mt.category, mt.active_version_id,
              tv.id AS version_id, tv.variants_json
       FROM message_templates mt
       LEFT JOIN template_versions tv ON tv.template_id = mt.id
       WHERE mt.id = $1::uuid AND mt.tenant_id = $2::uuid AND mt.project_id = $3::uuid AND mt.deleted_at IS NULL
       ORDER BY tv.version DESC NULLS LAST
       LIMIT 1`,
      templateId, tenantId, projectId,
    );
    if (!row) throw new NotFoundException('template not found');
    if (!row.active_version_id) throw new BadRequestException('template has no active version');
    if (!row.version_id) throw new BadRequestException('template has no version to submit');

    const variants = (row.variants_json ?? {}) as Record<string, unknown>;
    const wa = variants.WHATSAPP as
      | { template?: { name?: string; language?: string; components?: MetaTemplateComponent[] } }
      | undefined;
    if (!wa?.template?.name) {
      throw new BadRequestException(
        'template.variantsJson.WHATSAPP.template.name is required for HSM submission',
      );
    }

    const body: MetaSubmitBody = {
      name: wa.template.name,
      language: wa.template.language ?? 'en_US',
      category: this.categoryFor(row.category),
      components: wa.template.components ?? [],
    };

    const wabaID = this.cfg.get<string>('META_WABA_ID');
    const accessToken = this.cfg.get<string>('META_WHATSAPP_ACCESS_TOKEN');
    const apiVersion = this.cfg.get<string>('META_WHATSAPP_API_VERSION') ?? 'v21.0';

    if (!wabaID || !accessToken) {
      this.log.warn('Meta credentials not configured; submission stays in PENDING locally');
      await this.upsertWaTemplate(tenantId, projectId, 'local', wa.template as { name: string; language?: string; components?: MetaTemplateComponent[] }, row.category, 'PENDING', null);
      return { status: 'PENDING_APPROVAL' as const, metaTemplateId: null };
    }

    const url = `https://graph.facebook.com/${apiVersion}/${wabaID}/message_templates`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new BadRequestException(`Meta rejected submission: ${errText.slice(0, 280)}`);
    }
    const parsed = (await res.json()) as MetaSubmitResp;

    await this.upsertWaTemplate(tenantId, projectId, wabaID, wa.template as { name: string; language?: string; components?: MetaTemplateComponent[] }, row.category, 'PENDING', parsed.id);
    return { status: 'PENDING_APPROVAL' as const, metaTemplateId: parsed.id };
  }

  async poll(tenantId: string, projectId: string, templateId: string) {
    const [row] = await this.prisma.$queryRawUnsafe<TplRow[]>(
      `SELECT mt.id, mt.category, mt.active_version_id,
              tv.id AS version_id, tv.variants_json
       FROM message_templates mt
       LEFT JOIN template_versions tv ON tv.template_id = mt.id
       WHERE mt.id = $1::uuid AND mt.tenant_id = $2::uuid AND mt.project_id = $3::uuid AND mt.deleted_at IS NULL
       ORDER BY tv.version DESC NULLS LAST
       LIMIT 1`,
      templateId, tenantId, projectId,
    );
    if (!row) throw new NotFoundException('template not found');
    if (!row.version_id) throw new NotFoundException('no version on template');

    const variants = (row.variants_json ?? {}) as Record<string, unknown>;
    const wa = variants.WHATSAPP as
      | { template?: { name?: string; language?: string } }
      | undefined;
    const wabaID = this.cfg.get<string>('META_WABA_ID') ?? 'local';
    const waName = wa?.template?.name ?? '';
    const waLang = wa?.template?.language ?? 'en_US';

    const [waTpl] = await this.prisma.$queryRawUnsafe<WaTplRow[]>(
      `SELECT id, meta_template_id, status
       FROM whatsapp_templates
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid AND name = $3 AND waba_id = $4
         AND language = $5
       LIMIT 1`,
      tenantId, projectId, waName, wabaID, waLang,
    );
    const metaID = waTpl?.meta_template_id ?? null;
    const currentStatus = waTpl?.status ?? 'DRAFT';

    if (!metaID) return { status: currentStatus, metaTemplateId: null };

    const accessToken = this.cfg.get<string>('META_WHATSAPP_ACCESS_TOKEN');
    const apiVersion = this.cfg.get<string>('META_WHATSAPP_API_VERSION') ?? 'v21.0';
    if (!accessToken) return { status: currentStatus, metaTemplateId: metaID };

    const res = await fetch(
      `https://graph.facebook.com/${apiVersion}/${metaID}?fields=name,status,rejected_reason,category`,
      { headers: { Authorization: `Bearer ${accessToken}` } },
    );
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      this.log.warn(`Meta status fetch failed: ${errText.slice(0, 200)}`);
      return { status: currentStatus, metaTemplateId: metaID };
    }
    const parsed = (await res.json()) as MetaStatusResp;
    const nextDbStatus = mapMetaStatusForDb(parsed.status);

    if (waTpl && nextDbStatus !== currentStatus) {
      await this.prisma.$executeRawUnsafe(
        `UPDATE whatsapp_templates
         SET status = $2, rejection_reason = $3, last_polled_at = now(), updated_at = now()
         WHERE id = $1::uuid`,
        waTpl.id,
        nextDbStatus,
        parsed.rejected_reason ?? null,
      );
    }

    return {
      status: mapMetaStatusPublic(parsed.status),
      metaTemplateId: metaID,
      metaStatus: parsed.status,
      rejectedReason: parsed.rejected_reason,
    };
  }

  private async upsertWaTemplate(
    tenantId: string,
    projectId: string,
    wabaId: string,
    template: { name: string; language?: string; components?: MetaTemplateComponent[] },
    category: string | null,
    status: string,
    metaTemplateId: string | null,
  ): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO whatsapp_templates
         (tenant_id, project_id, waba_id, name, language, category, components,
          status, meta_template_id, submitted_at)
       VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7::jsonb, $8, $9, now())
       ON CONFLICT (waba_id, name, language) DO UPDATE
         SET status           = EXCLUDED.status,
             meta_template_id = EXCLUDED.meta_template_id,
             components       = EXCLUDED.components,
             submitted_at     = now(),
             updated_at       = now()`,
      tenantId,
      projectId,
      wabaId,
      template.name,
      template.language ?? 'en_US',
      this.categoryFor(category),
      JSON.stringify(template.components ?? []),
      status,
      metaTemplateId,
    );
  }

  private categoryFor(category: string | null): MetaSubmitBody['category'] {
    switch ((category ?? '').toLowerCase()) {
      case 'auth': return 'AUTHENTICATION';
      case 'marketing': return 'MARKETING';
      default: return 'UTILITY';
    }
  }
}

function mapMetaStatusForDb(s: MetaStatusResp['status']): string {
  switch (s) {
    case 'APPROVED': return 'APPROVED';
    case 'REJECTED': return 'REJECTED';
    case 'PAUSED': return 'PAUSED';
    case 'DISABLED': return 'DISABLED';
    case 'IN_APPEAL': return 'IN_APPEAL';
    default: return 'PENDING';
  }
}

function mapMetaStatusPublic(s: MetaStatusResp['status']): string {
  switch (s) {
    case 'APPROVED': return 'APPROVED';
    case 'REJECTED': return 'REJECTED';
    case 'PAUSED': case 'DISABLED': return 'ARCHIVED';
    default: return 'PENDING_APPROVAL';
  }
}
