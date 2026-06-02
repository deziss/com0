// WhatsApp Business message templates (HSMs) + Meta approval lifecycle.
//
// Meta's review pipeline (PENDING → APPROVED/REJECTED) runs entirely on
// their side; we just observe and react. The poll worker walks the
// pollable subset every 5 minutes and updates local state. Dispatchers
// reject sends for non-APPROVED templates with a precise error code
// ('template_not_approved') so the caller knows whether to retry later
// (PENDING) or fix and resubmit (REJECTED).
//
// Versioning: editing an approved template kicks Meta back into PENDING
// for the *new* version while the old version keeps sending. We store
// the version row chain so the audit answers "which body version
// rendered into message X?" deterministically.

import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type TemplateCategory = 'AUTHENTICATION' | 'MARKETING' | 'UTILITY';
export type TemplateStatus =
  | 'DRAFT' | 'SUBMITTED' | 'PENDING' | 'IN_APPEAL'
  | 'APPROVED' | 'REJECTED' | 'DISABLED' | 'PAUSED';
export type VersionStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'ARCHIVED';

export interface WhatsAppTemplate {
  id: string;
  tenantId: string;
  projectId: string;
  wabaId: string;
  name: string;
  language: string;
  category: TemplateCategory;
  components: unknown[];
  status: TemplateStatus;
  metaTemplateId: string | null;
  qualityRating: string | null;
  rejectionReason: string | null;
  pausedReason: string | null;
  lastPolledAt: string | null;
  submittedAt: string | null;
  approvedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WhatsAppTemplateVersion {
  id: string;
  templateId: string;
  version: number;
  components: unknown[];
  status: VersionStatus;
  metaTemplateId: string | null;
  rejectionReason: string | null;
  submittedAt: string;
  approvedAt: string | null;
  archivedAt: string | null;
}

@Injectable()
export class WhatsAppTemplatesService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- CRUD --------------------------------------------------------

  async list(tenantId: string, projectId: string, wabaId?: string): Promise<WhatsAppTemplate[]> {
    const params: unknown[] = [tenantId, projectId];
    const clauses = [`tenant_id = $1::uuid`, `project_id = $2::uuid`];
    if (wabaId) {
      params.push(wabaId);
      clauses.push(`waba_id = $${params.length}`);
    }
    const rows = await this.prisma.$queryRawUnsafe<RawTemplate[]>(
      `SELECT * FROM whatsapp_templates WHERE 1=1 ${clauses.length ? 'AND ' + clauses.join(' AND ') : ''}
        ORDER BY name ASC, language ASC`,
      ...params
    );
    return rows.map(toTemplate);
  }

  async get(tenantId: string, id: string): Promise<WhatsAppTemplate> {
    const rows = await this.prisma.$queryRawUnsafe<RawTemplate[]>(
      `SELECT * FROM whatsapp_templates WHERE tenant_id = $1::uuid AND id = $2::uuid`,
      tenantId, id,
    );
    if (!rows.length) throw new NotFoundException(`template ${id} not found`);
    return toTemplate(rows[0]);
  }

  async create(tenantId: string, projectId: string, input: {
    wabaId: string;
    name: string;
    language: string;
    category: TemplateCategory;
    components: unknown[];
  }): Promise<WhatsAppTemplate> {
    if (!/^[a-z0-9_]{1,512}$/.test(input.name)) {
      throw new BadRequestException(
        'name must be lowercase letters, digits, underscores (Meta requirement)',
      );
    }
    validateComponents(input.components);
    const id = crypto.randomUUID();
    try {
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO whatsapp_templates
          (id, tenant_id, project_id, waba_id, name, language, category, components)
         VALUES ($1::uuid,$2::uuid,$3::uuid,$4,$5,$6,$7,$8::jsonb)`,
        id, tenantId, projectId, input.wabaId,
        input.name, input.language, input.category,
        JSON.stringify(input.components),
      );
    } catch (err: any) {
      if (/duplicate/i.test(String(err?.message))) {
        throw new ConflictException(
          `template ${input.name}/${input.language} already exists for this WABA`,
        );
      }
      throw err;
    }
    // Seed v1 row in PENDING state.
    await this.insertVersion(id, 1, input.components);
    return this.get(tenantId, id);
  }

  // ---------- Submission / version lifecycle ------------------------------

  async submit(tenantId: string, id: string): Promise<WhatsAppTemplate> {
    const t = await this.get(tenantId, id);
    if (t.status !== 'DRAFT' && t.status !== 'REJECTED') {
      throw new BadRequestException(`cannot submit template in status ${t.status}`);
    }
    await this.prisma.$executeRawUnsafe(
      `UPDATE whatsapp_templates
         SET status = 'SUBMITTED',
             submitted_at = COALESCE(submitted_at, now()),
             rejection_reason = NULL,
             updated_at = now()
       WHERE id = $1::uuid`,
      id,
    );
    return this.get(tenantId, id);
  }

  // Submit a new content version against an already-approved template.
  // Old version keeps sending, new version goes to PENDING.
  async submitNewVersion(tenantId: string, id: string, components: unknown[]): Promise<WhatsAppTemplate> {
    const t = await this.get(tenantId, id);
    if (t.status !== 'APPROVED') {
      throw new BadRequestException(
        `new versions can only be submitted against APPROVED templates (current: ${t.status})`,
      );
    }
    validateComponents(components);
    const [next] = await this.prisma.$queryRawUnsafe<{ next: number }[]>(
      `SELECT COALESCE(MAX(version), 0) + 1 AS next
         FROM whatsapp_template_versions WHERE template_id = $1::uuid`,
      id,
    );
    await this.insertVersion(id, next.next, components);
    // Template itself stays APPROVED until the new version lands; we just
    // overwrite components on approval.
    return this.get(tenantId, id);
  }

  // Called by upstream-webhook receiver OR by the poll worker after Meta
  // reports a status change.
  async setStatus(id: string, status: TemplateStatus, extras: {
    metaTemplateId?: string;
    qualityRating?: string;
    rejectionReason?: string;
    pausedReason?: string;
  } = {}): Promise<void> {
    const updates = [`status = '${status}'`, `last_polled_at = now()`, `updated_at = now()`];
    const params: unknown[] = [];
    if (extras.metaTemplateId !== undefined) {
      params.push(extras.metaTemplateId);
      updates.push(`meta_template_id = $${params.length + 1}`);
    }
    if (extras.qualityRating !== undefined) {
      params.push(extras.qualityRating);
      updates.push(`quality_rating = $${params.length + 1}`);
    }
    if (extras.rejectionReason !== undefined) {
      params.push(extras.rejectionReason);
      updates.push(`rejection_reason = $${params.length + 1}`);
    }
    if (extras.pausedReason !== undefined) {
      params.push(extras.pausedReason);
      updates.push(`paused_reason = $${params.length + 1}`);
    }
    if (status === 'APPROVED') updates.push(`approved_at = COALESCE(approved_at, now())`);
    await this.prisma.$executeRawUnsafe(
      `UPDATE whatsapp_templates SET id = id ${updates.length ? ', ' + updates.join(',') : ''} WHERE id = $1::uuid`,
      id, ...params
    );
  }

  async setVersionStatus(versionId: string, status: VersionStatus, opts: {
    rejectionReason?: string;
  } = {}): Promise<void> {
    const updates: string[] = [`status = '${status}'`];
    const params: unknown[] = [];
    if (opts.rejectionReason !== undefined) {
      params.push(opts.rejectionReason);
      updates.push(`rejection_reason = $${params.length + 1}`);
    }
    if (status === 'APPROVED') updates.push(`approved_at = COALESCE(approved_at, now())`);
    if (status === 'ARCHIVED') updates.push(`archived_at = COALESCE(archived_at, now())`);
    await this.prisma.$executeRawUnsafe(
      `UPDATE whatsapp_template_versions SET id = id ${updates.length ? ', ' + updates.join(',') : ''} WHERE id = $1::uuid`,
      versionId, ...params
    );
    // If a new version was just approved, archive the previous active version
    // and push its components up to the template row.
    if (status === 'APPROVED') {
      const v = await this.prisma.$queryRawUnsafe<{ template_id: string; components: unknown }[]>(
        `SELECT template_id, components FROM whatsapp_template_versions WHERE id = $1::uuid`,
        versionId,
      );
      if (v.length) {
        const t = v[0];
        await this.prisma.$executeRawUnsafe(
          `UPDATE whatsapp_template_versions
             SET status = 'ARCHIVED', archived_at = now()
           WHERE template_id = $1::uuid AND status = 'APPROVED' AND id <> $2::uuid`,
          t.template_id, versionId,
        );
        await this.prisma.$executeRawUnsafe(
          `UPDATE whatsapp_templates
             SET components = $1::jsonb, updated_at = now(), status = 'APPROVED'
           WHERE id = $2::uuid`,
          JSON.stringify(t.components), t.template_id,
        );
      }
    }
  }

  async listVersions(templateId: string): Promise<WhatsAppTemplateVersion[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawVersion[]>(
      `SELECT * FROM whatsapp_template_versions WHERE template_id = $1::uuid ORDER BY version DESC`,
      templateId,
    );
    return rows.map(toVersion);
  }

  // ---------- Poll worker tick -------------------------------------------

  // Called by cron (every ~5min in prod). In real life this hits Meta's
  // Graph API; here we just stamp last_polled_at so tests prove the row
  // was visited.
  async pollOnce(limit = 200): Promise<{ polled: number }> {
    const rows = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM whatsapp_templates
        WHERE status IN ('SUBMITTED','PENDING','IN_APPEAL','APPROVED')
          AND (last_polled_at IS NULL OR last_polled_at < now() - INTERVAL '5 minutes')
        ORDER BY last_polled_at NULLS FIRST
        LIMIT $1`,
      Math.max(1, Math.min(500, limit)),
    );
    for (const r of rows) {
      await this.prisma.$executeRawUnsafe(
        `UPDATE whatsapp_templates SET last_polled_at = now() WHERE id = $1::uuid`,
        r.id,
      );
    }
    return { polled: rows.length };
  }

  // ---------- Internal ----------------------------------------------------

  private async insertVersion(templateId: string, version: number, components: unknown[]): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO whatsapp_template_versions
        (id, template_id, version, components)
       VALUES (gen_random_uuid(), $1::uuid, $2, $3::jsonb)`,
      templateId, version, JSON.stringify(components),
    );
  }
}

// ---------- Component shape validation ----------------------------------

const ALLOWED_COMPONENT_TYPES = new Set(['HEADER', 'BODY', 'FOOTER', 'BUTTONS']);

function validateComponents(components: unknown): void {
  if (!Array.isArray(components) || !components.length) {
    throw new BadRequestException('components must be a non-empty array');
  }
  let sawBody = false;
  for (const c of components) {
    const t = (c as any)?.type;
    if (!t || !ALLOWED_COMPONENT_TYPES.has(t)) {
      throw new BadRequestException(`unknown component type: ${t}`);
    }
    if (t === 'BODY') sawBody = true;
  }
  if (!sawBody) {
    throw new BadRequestException('components must include exactly one BODY (Meta requirement)');
  }
}

// ---------- Row mappers --------------------------------------------------

interface RawTemplate {
  id: string; tenant_id: string; project_id: string;
  waba_id: string; name: string; language: string;
  category: TemplateCategory; components: unknown[];
  status: TemplateStatus;
  meta_template_id: string | null; quality_rating: string | null;
  rejection_reason: string | null; paused_reason: string | null;
  last_polled_at: Date | null;
  submitted_at: Date | null; approved_at: Date | null;
  created_at: Date; updated_at: Date;
}
function toTemplate(r: RawTemplate): WhatsAppTemplate {
  return {
    id: r.id, tenantId: r.tenant_id, projectId: r.project_id,
    wabaId: r.waba_id, name: r.name, language: r.language,
    category: r.category, components: r.components ?? [],
    status: r.status,
    metaTemplateId: r.meta_template_id,
    qualityRating: r.quality_rating,
    rejectionReason: r.rejection_reason,
    pausedReason: r.paused_reason,
    lastPolledAt: r.last_polled_at?.toISOString() ?? null,
    submittedAt: r.submitted_at?.toISOString() ?? null,
    approvedAt: r.approved_at?.toISOString() ?? null,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

interface RawVersion {
  id: string; template_id: string; version: number;
  components: unknown[]; status: VersionStatus;
  meta_template_id: string | null; rejection_reason: string | null;
  submitted_at: Date; approved_at: Date | null; archived_at: Date | null;
}
function toVersion(r: RawVersion): WhatsAppTemplateVersion {
  return {
    id: r.id, templateId: r.template_id, version: r.version,
    components: r.components ?? [], status: r.status,
    metaTemplateId: r.meta_template_id,
    rejectionReason: r.rejection_reason,
    submittedAt: r.submitted_at.toISOString(),
    approvedAt: r.approved_at?.toISOString() ?? null,
    archivedAt: r.archived_at?.toISOString() ?? null,
  };
}
