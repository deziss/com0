// WhatsApp HSM (Highly Structured Message) approval flow.
//
// Three states from Meta's perspective:
//
//   PENDING    — submitted, awaiting Meta review (24h–7 days, usually <2h)
//   APPROVED   — usable for outbound HSM sends
//   REJECTED   — Meta declined; review reason then resubmit a new version
//
// We mirror those onto our TemplateStatus enum:
//
//   submit() ⇒ status = PENDING_APPROVAL
//   poll()   ⇒ APPROVED | REJECTED based on Meta response
//
// Storage shape: the per-version `lifecycleJson` carries Meta's template
// id + the rejection reason. We deliberately don't index per-Meta-account
// state because the same template variant can be submitted under multiple
// WABAs (e.g. EU + US accounts); the dashboard surfaces the *latest*
// known state and a per-WABA breakdown is added when needed.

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

@Injectable()
export class WhatsAppHSMService {
  private readonly log = new Logger(WhatsAppHSMService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly cfg: ConfigService,
  ) {}

  /**
   * Submit a template version for Meta approval. The template's active
   * version is what gets submitted — versioning means a re-submission
   * after rejection is just `editVersion + submit` again, with no
   * downtime on previously-approved versions.
   */
  async submit(tenantId: string, projectId: string, templateId: string) {
    const tpl = await this.prisma.messageTemplate.findFirst({
      where: { id: templateId, tenantId, projectId, deletedAt: null },
      include: {
        versions: { orderBy: { version: 'desc' }, take: 1 },
      },
    });
    if (!tpl) throw new NotFoundException('template not found');
    if (!tpl.activeVersionId) throw new BadRequestException('template has no active version');
    const version = tpl.versions[0];
    if (!version) throw new BadRequestException('template has no version to submit');

    const variants = version.variantsJson as Record<string, unknown>;
    const wa = variants.WHATSAPP as
      | {
          template?: {
            name?: string;
            language?: string;
            components?: MetaTemplateComponent[];
          };
        }
      | undefined;
    if (!wa?.template?.name) {
      throw new BadRequestException(
        'template.variantsJson.WHATSAPP.template.name is required for HSM submission',
      );
    }

    const body: MetaSubmitBody = {
      name: wa.template.name,
      language: wa.template.language ?? 'en_US',
      category: this.categoryFor(tpl.category),
      components: wa.template.components ?? [],
    };

    const wabaID = this.cfg.get<string>('META_WABA_ID');
    const accessToken = this.cfg.get<string>('META_WHATSAPP_ACCESS_TOKEN');
    const apiVersion = this.cfg.get<string>('META_WHATSAPP_API_VERSION') ?? 'v21.0';
    if (!wabaID || !accessToken) {
      // Local dev: skip Meta and mark PENDING_APPROVAL straight away. The
      // poll() path tolerates a missing meta_template_id by returning
      // PENDING — useful when the dashboard wants to walk the lifecycle
      // without a real WABA connected.
      this.log.warn('Meta credentials not configured; submission stays in PENDING_APPROVAL locally');
      await this.markPending(version.id, tpl.id, null);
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

    await this.markPending(version.id, tpl.id, parsed.id);
    return { status: 'PENDING_APPROVAL' as const, metaTemplateId: parsed.id };
  }

  /**
   * Poll Meta for the latest approval status. Idempotent + safe to call
   * from the dashboard (manual refresh) or from a background poller.
   */
  async poll(tenantId: string, projectId: string, templateId: string) {
    const tpl = await this.prisma.messageTemplate.findFirst({
      where: { id: templateId, tenantId, projectId, deletedAt: null },
      include: {
        versions: { orderBy: { version: 'desc' }, take: 1 },
      },
    });
    if (!tpl) throw new NotFoundException('template not found');
    const version = tpl.versions[0];
    if (!version) throw new NotFoundException('no version on template');

    const lifecycle = (version as unknown as { lifecycleJson?: { metaTemplateId?: string } }).lifecycleJson ?? {};
    // versionsJson doesn't have a lifecycle column today — we stash on
    // template_versions via a direct update below. Reading via raw query
    // keeps the Prisma type narrow.
    const rows = await this.prisma.$queryRawUnsafe<Array<{ lifecycle_json: { metaTemplateId?: string } | null }>>(
      `SELECT lifecycle_json FROM template_versions WHERE id = $1 LIMIT 1`,
      version.id,
    );
    const metaID = rows[0]?.lifecycle_json?.metaTemplateId ?? lifecycle.metaTemplateId ?? null;
    if (!metaID) {
      // No Meta id stamped — either local dev or never submitted.
      return { status: tpl.status, metaTemplateId: null };
    }

    const accessToken = this.cfg.get<string>('META_WHATSAPP_ACCESS_TOKEN');
    const apiVersion = this.cfg.get<string>('META_WHATSAPP_API_VERSION') ?? 'v21.0';
    if (!accessToken) {
      return { status: tpl.status, metaTemplateId: metaID };
    }
    const res = await fetch(
      `https://graph.facebook.com/${apiVersion}/${metaID}?fields=name,status,rejected_reason,category`,
      { headers: { Authorization: `Bearer ${accessToken}` } },
    );
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      this.log.warn(`Meta status fetch failed: ${errText.slice(0, 200)}`);
      return { status: tpl.status, metaTemplateId: metaID };
    }
    const parsed = (await res.json()) as MetaStatusResp;
    const next = mapMetaStatus(parsed.status);

    if (next !== tpl.status) {
      await this.prisma.messageTemplate.update({
        where: { id: tpl.id },
        data: { status: next },
      });
      // Persist the rejection reason on the version so the dashboard can
      // surface it next to the status pill.
      await this.prisma.$executeRawUnsafe(
        `UPDATE template_versions
         SET    lifecycle_json = COALESCE(lifecycle_json, '{}'::jsonb) || $2::jsonb
         WHERE  id = $1`,
        version.id,
        JSON.stringify({
          metaTemplateId: metaID,
          metaStatus: parsed.status,
          rejectedReason: parsed.rejected_reason ?? null,
          observedAt: new Date().toISOString(),
        }),
      );
    }
    return {
      status: next,
      metaTemplateId: metaID,
      metaStatus: parsed.status,
      rejectedReason: parsed.rejected_reason,
    };
  }

  private async markPending(versionId: string, templateId: string, metaTemplateId: string | null) {
    await this.prisma.messageTemplate.update({
      where: { id: templateId },
      data: { status: 'PENDING_APPROVAL' },
    });
    await this.prisma.$executeRawUnsafe(
      `UPDATE template_versions
       SET    lifecycle_json = COALESCE(lifecycle_json, '{}'::jsonb) || $2::jsonb
       WHERE  id = $1`,
      versionId,
      JSON.stringify({
        metaTemplateId,
        metaStatus: 'PENDING',
        submittedAt: new Date().toISOString(),
      }),
    );
  }

  private categoryFor(category: string | null): MetaSubmitBody['category'] {
    switch ((category ?? '').toLowerCase()) {
      case 'auth':
        return 'AUTHENTICATION';
      case 'marketing':
        return 'MARKETING';
      default:
        return 'UTILITY';
    }
  }
}

function mapMetaStatus(s: MetaStatusResp['status']): 'DRAFT' | 'PENDING_APPROVAL' | 'APPROVED' | 'REJECTED' | 'ARCHIVED' {
  switch (s) {
    case 'APPROVED':
      return 'APPROVED';
    case 'REJECTED':
      return 'REJECTED';
    case 'PAUSED':
    case 'DISABLED':
      return 'ARCHIVED';
    case 'IN_APPEAL':
    case 'PENDING':
    default:
      return 'PENDING_APPROVAL';
  }
}
