// India DLT (TRAI) registration — entity + header + template lifecycle.
//
// Why three nested resources: TRAI's mandate is strict. Every outbound
// SMS to an Indian number must reference (a) the registered Principal
// Entity, (b) the registered Header (sender id), and (c) the exact
// registered Template. Operators (Jio/Airtel/VI/BSNL) each scrub at the
// SMSC: if the message body doesn't match an approved template
// character-for-character (minus `{#var#}` spans), it's dropped. So we
// store the canonical body and the SMS dispatcher templates *against*
// it, then submits the resulting message + dlt_template_id at send time.
//
// Poll worker semantics mirror TCR: every ~30 min for PENDING rows; the
// `pollOnce()` test surface stamps `last_polled_at` and is callable from
// the admin UI for manual reconciliation.

import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type EntityStatus = 'PENDING' | 'VERIFIED' | 'REJECTED' | 'SUSPENDED' | 'BLACKLISTED';
export type HeaderStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'SUSPENDED';
export type TemplateStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'SUSPENDED';
export type EntityType = 'LLC' | 'PARTNERSHIP' | 'PROPRIETORSHIP' | 'GOVERNMENT' | 'PUBLIC_LTD' | 'OTHER';
export type HeaderType = 'PROMO' | 'TRANS' | 'OTP' | 'SERV';
export type TemplateType = 'PROMO' | 'TRANS' | 'OTP' | 'SERVICE_IMPLICIT' | 'SERVICE_EXPLICIT';

export interface DltEntity {
  id: string;
  tenantId: string;
  projectId: string | null;
  peId: string | null;
  legalName: string;
  pan: string | null;
  gstin: string | null;
  entityType: EntityType;
  contactEmail: string;
  contactPhone: string | null;
  status: EntityStatus;
  registrar: string | null;
  rejectionReason: string | null;
  lastPolledAt: string | null;
  verifiedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DltHeader {
  id: string;
  entityId: string;
  tenantId: string;
  header: string;
  headerType: HeaderType;
  dltHeaderId: string | null;
  status: HeaderStatus;
  operatorStatus: Record<string, string>;
  rejectionReason: string | null;
  lastPolledAt: string | null;
  approvedAt: string | null;
  createdAt: string;
}

export interface DltTemplate {
  id: string;
  entityId: string;
  headerId: string;
  tenantId: string;
  dltTemplateId: string | null;
  templateType: TemplateType;
  body: string;
  status: TemplateStatus;
  operatorStatus: Record<string, string>;
  rejectionReason: string | null;
  lastPolledAt: string | null;
  approvedAt: string | null;
  createdAt: string;
}

@Injectable()
export class IndiaDltService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Entities ---------------------------------------------------

  async listEntities(tenantId: string): Promise<DltEntity[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawEntity[]>(
      `SELECT * FROM india_dlt_entities WHERE tenant_id = $1::uuid ORDER BY created_at DESC`,
      tenantId,
    );
    return rows.map(toEntity);
  }

  async getEntity(tenantId: string, id: string): Promise<DltEntity> {
    const rows = await this.prisma.$queryRawUnsafe<RawEntity[]>(
      `SELECT * FROM india_dlt_entities WHERE tenant_id = $1::uuid AND id = $2::uuid`,
      tenantId, id,
    );
    if (!rows.length) throw new NotFoundException(`entity ${id} not found`);
    return toEntity(rows[0]);
  }

  async createEntity(tenantId: string, input: {
    projectId?: string;
    legalName: string;
    pan?: string;
    gstin?: string;
    entityType: EntityType;
    contactEmail: string;
    contactPhone?: string;
    registrar?: string;
  }): Promise<DltEntity> {
    if (input.entityType !== 'PROPRIETORSHIP' && !input.gstin && !input.pan) {
      throw new BadRequestException('non-proprietorship entities require PAN or GSTIN');
    }
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO india_dlt_entities
        (id, tenant_id, project_id, legal_name, pan, gstin, entity_type,
         contact_email, contact_phone, registrar)
       VALUES ($1::uuid,$2::uuid,$3,$4,$5,$6,$7,$8,$9,$10)`,
      id, tenantId, input.projectId ?? null,
      input.legalName, input.pan ?? null, input.gstin ?? null,
      input.entityType, input.contactEmail,
      input.contactPhone ?? null, input.registrar ?? null,
    );
    return this.getEntity(tenantId, id);
  }

  async setEntityStatus(id: string, status: EntityStatus, extras: {
    peId?: string;
    rejectionReason?: string;
  } = {}): Promise<void> {
    const updates = [`status = '${status}'`, `last_polled_at = now()`, `updated_at = now()`];
    const params: unknown[] = [];
    if (extras.peId !== undefined) {
      params.push(extras.peId);
      updates.push(`pe_id = $${params.length + 1}`);
    }
    if (extras.rejectionReason !== undefined) {
      params.push(extras.rejectionReason);
      updates.push(`rejection_reason = $${params.length + 1}`);
    }
    if (status === 'VERIFIED') updates.push(`verified_at = COALESCE(verified_at, now())`);
    await this.prisma.$executeRawUnsafe(
      `UPDATE india_dlt_entities SET ${updates.join(',')} WHERE id = $1::uuid`,
      id, ...params,
    );
  }

  // ---------- Headers ----------------------------------------------------

  async listHeaders(tenantId: string, entityId?: string): Promise<DltHeader[]> {
    const sql = entityId
      ? `SELECT * FROM india_dlt_headers WHERE tenant_id = $1::uuid AND entity_id = $2::uuid ORDER BY created_at DESC`
      : `SELECT * FROM india_dlt_headers WHERE tenant_id = $1::uuid ORDER BY created_at DESC`;
    const params: unknown[] = entityId ? [tenantId, entityId] : [tenantId];
    const rows = await this.prisma.$queryRawUnsafe<RawHeader[]>(sql, ...params);
    return rows.map(toHeader);
  }

  async createHeader(tenantId: string, input: {
    entityId: string;
    header: string;
    headerType: HeaderType;
  }): Promise<DltHeader> {
    const entity = await this.getEntity(tenantId, input.entityId);
    if (entity.status !== 'VERIFIED') {
      throw new BadRequestException(
        `entity ${input.entityId} is ${entity.status}; must be VERIFIED to register headers`,
      );
    }
    // Validate header format per TRAI spec.
    if (input.headerType === 'PROMO' && !/^[A-Z]{2}-[A-Z0-9]{6}$/.test(input.header)) {
      throw new BadRequestException('promotional header must be format XX-YYYYYY (TRAI rule)');
    }
    if (input.headerType !== 'PROMO' && !/^[A-Z0-9]{3,11}$/.test(input.header)) {
      throw new BadRequestException('transactional/OTP/service header must be 3-11 alphanumeric');
    }
    const id = crypto.randomUUID();
    try {
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO india_dlt_headers
          (id, entity_id, tenant_id, header, header_type)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5)`,
        id, input.entityId, tenantId, input.header, input.headerType,
      );
    } catch (err: any) {
      if (/duplicate/i.test(String(err?.message))) {
        throw new ConflictException(`header ${input.header} already registered for entity`);
      }
      throw err;
    }
    return this.getHeader(id);
  }

  async getHeader(id: string): Promise<DltHeader> {
    const rows = await this.prisma.$queryRawUnsafe<RawHeader[]>(
      `SELECT * FROM india_dlt_headers WHERE id = $1::uuid`, id,
    );
    if (!rows.length) throw new NotFoundException(`header ${id} not found`);
    return toHeader(rows[0]);
  }

  async setHeaderStatus(id: string, status: HeaderStatus, extras: {
    dltHeaderId?: string;
    operatorStatus?: Record<string, string>;
    rejectionReason?: string;
  } = {}): Promise<void> {
    const updates = [`status = '${status}'`, `last_polled_at = now()`];
    const params: unknown[] = [];
    if (extras.dltHeaderId !== undefined) {
      params.push(extras.dltHeaderId);
      updates.push(`dlt_header_id = $${params.length + 1}`);
    }
    if (extras.operatorStatus !== undefined) {
      params.push(JSON.stringify(extras.operatorStatus));
      updates.push(`operator_status = $${params.length + 1}::jsonb`);
    }
    if (extras.rejectionReason !== undefined) {
      params.push(extras.rejectionReason);
      updates.push(`rejection_reason = $${params.length + 1}`);
    }
    if (status === 'APPROVED') updates.push(`approved_at = COALESCE(approved_at, now())`);
    await this.prisma.$executeRawUnsafe(
      `UPDATE india_dlt_headers SET ${updates.join(',')} WHERE id = $1::uuid`,
      id, ...params,
    );
  }

  // ---------- Templates --------------------------------------------------

  async listTemplates(tenantId: string, headerId?: string): Promise<DltTemplate[]> {
    const sql = headerId
      ? `SELECT * FROM india_dlt_templates WHERE tenant_id = $1::uuid AND header_id = $2::uuid ORDER BY created_at DESC`
      : `SELECT * FROM india_dlt_templates WHERE tenant_id = $1::uuid ORDER BY created_at DESC`;
    const params: unknown[] = headerId ? [tenantId, headerId] : [tenantId];
    const rows = await this.prisma.$queryRawUnsafe<RawTemplate[]>(sql, ...params);
    return rows.map(toTemplate);
  }

  async createTemplate(tenantId: string, input: {
    headerId: string;
    templateType: TemplateType;
    body: string;
  }): Promise<DltTemplate> {
    if (!input.body || input.body.length > 1000) {
      throw new BadRequestException('body must be non-empty and ≤1000 chars (TRAI limit)');
    }
    const header = await this.getHeader(input.headerId);
    if (header.status !== 'APPROVED') {
      throw new BadRequestException(
        `header ${input.headerId} is ${header.status}; must be APPROVED to author templates`,
      );
    }
    if (header.tenantId !== tenantId) {
      throw new BadRequestException(`header does not belong to this tenant`);
    }
    const id = crypto.randomUUID();
    try {
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO india_dlt_templates
          (id, entity_id, header_id, tenant_id, template_type, body)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6)`,
        id, header.entityId, input.headerId, tenantId,
        input.templateType, input.body,
      );
    } catch (err: any) {
      if (/duplicate/i.test(String(err?.message))) {
        throw new ConflictException(`template body already registered against this header`);
      }
      throw err;
    }
    return this.getTemplate(id);
  }

  async getTemplate(id: string): Promise<DltTemplate> {
    const rows = await this.prisma.$queryRawUnsafe<RawTemplate[]>(
      `SELECT * FROM india_dlt_templates WHERE id = $1::uuid`, id,
    );
    if (!rows.length) throw new NotFoundException(`template ${id} not found`);
    return toTemplate(rows[0]);
  }

  async setTemplateStatus(id: string, status: TemplateStatus, extras: {
    dltTemplateId?: string;
    operatorStatus?: Record<string, string>;
    rejectionReason?: string;
  } = {}): Promise<void> {
    const updates = [`status = '${status}'`, `last_polled_at = now()`];
    const params: unknown[] = [];
    if (extras.dltTemplateId !== undefined) {
      params.push(extras.dltTemplateId);
      updates.push(`dlt_template_id = $${params.length + 1}`);
    }
    if (extras.operatorStatus !== undefined) {
      params.push(JSON.stringify(extras.operatorStatus));
      updates.push(`operator_status = $${params.length + 1}::jsonb`);
    }
    if (extras.rejectionReason !== undefined) {
      params.push(extras.rejectionReason);
      updates.push(`rejection_reason = $${params.length + 1}`);
    }
    if (status === 'APPROVED') updates.push(`approved_at = COALESCE(approved_at, now())`);
    await this.prisma.$executeRawUnsafe(
      `UPDATE india_dlt_templates SET ${updates.join(',')} WHERE id = $1::uuid`,
      id, ...params,
    );
  }

  // Dispatcher-facing: resolve a tenant's text body to a DLT template id
  // before sending. Returns null if no approved template matches (caller
  // refuses the send with a clear error).
  async resolveForSend(input: {
    tenantId: string;
    header: string;
    body: string;
  }): Promise<{ dltTemplateId: string; templateId: string } | null> {
    const rows = await this.prisma.$queryRawUnsafe<{
      id: string; dlt_template_id: string | null;
    }[]>(
      `SELECT t.id, t.dlt_template_id
         FROM india_dlt_templates t
         JOIN india_dlt_headers h ON h.id = t.header_id
        WHERE t.tenant_id = $1::uuid
          AND h.header = $2
          AND t.status = 'APPROVED'
          AND h.status = 'APPROVED'
          AND t.body = $3
        LIMIT 1`,
      input.tenantId, input.header, input.body,
    );
    if (!rows.length || !rows[0].dlt_template_id) return null;
    return { templateId: rows[0].id, dltTemplateId: rows[0].dlt_template_id };
  }

  // ---------- Poll worker tick -------------------------------------------

  async pollOnce(limit = 200): Promise<{ polled: number }> {
    const rows = await this.prisma.$queryRawUnsafe<{ id: string; kind: string }[]>(
      `(SELECT id, 'entity' AS kind FROM india_dlt_entities
          WHERE status IN ('PENDING','VERIFIED')
            AND (last_polled_at IS NULL OR last_polled_at < now() - INTERVAL '30 minutes'))
        UNION ALL
       (SELECT id, 'header' FROM india_dlt_headers
          WHERE status IN ('PENDING','APPROVED')
            AND (last_polled_at IS NULL OR last_polled_at < now() - INTERVAL '30 minutes'))
        UNION ALL
       (SELECT id, 'template' FROM india_dlt_templates
          WHERE status IN ('PENDING','APPROVED')
            AND (last_polled_at IS NULL OR last_polled_at < now() - INTERVAL '30 minutes'))
        LIMIT ${Math.max(1, Math.min(500, limit))}`,
    );
    for (const r of rows) {
      const table = r.kind === 'entity' ? 'india_dlt_entities'
        : r.kind === 'header' ? 'india_dlt_headers'
        : 'india_dlt_templates';
      await this.prisma.$executeRawUnsafe(
        `UPDATE ${table} SET last_polled_at = now() WHERE id = $1::uuid`,
        r.id,
      );
    }
    return { polled: rows.length };
  }
}

// ---------- Row mappers --------------------------------------------------

interface RawEntity {
  id: string; tenant_id: string; project_id: string | null;
  pe_id: string | null;
  legal_name: string; pan: string | null; gstin: string | null;
  entity_type: EntityType; contact_email: string;
  contact_phone: string | null;
  status: EntityStatus; registrar: string | null;
  rejection_reason: string | null;
  last_polled_at: Date | null; verified_at: Date | null;
  created_at: Date; updated_at: Date;
}
function toEntity(r: RawEntity): DltEntity {
  return {
    id: r.id, tenantId: r.tenant_id, projectId: r.project_id,
    peId: r.pe_id, legalName: r.legal_name,
    pan: r.pan, gstin: r.gstin,
    entityType: r.entity_type, contactEmail: r.contact_email,
    contactPhone: r.contact_phone, status: r.status,
    registrar: r.registrar,
    rejectionReason: r.rejection_reason,
    lastPolledAt: r.last_polled_at?.toISOString() ?? null,
    verifiedAt: r.verified_at?.toISOString() ?? null,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

interface RawHeader {
  id: string; entity_id: string; tenant_id: string;
  header: string; header_type: HeaderType;
  dlt_header_id: string | null;
  status: HeaderStatus;
  operator_status: Record<string, string>;
  rejection_reason: string | null;
  last_polled_at: Date | null; approved_at: Date | null;
  created_at: Date;
}
function toHeader(r: RawHeader): DltHeader {
  return {
    id: r.id, entityId: r.entity_id, tenantId: r.tenant_id,
    header: r.header, headerType: r.header_type,
    dltHeaderId: r.dlt_header_id,
    status: r.status,
    operatorStatus: r.operator_status ?? {},
    rejectionReason: r.rejection_reason,
    lastPolledAt: r.last_polled_at?.toISOString() ?? null,
    approvedAt: r.approved_at?.toISOString() ?? null,
    createdAt: r.created_at.toISOString(),
  };
}

interface RawTemplate {
  id: string; entity_id: string; header_id: string; tenant_id: string;
  dlt_template_id: string | null; template_type: TemplateType;
  body: string;
  status: TemplateStatus;
  operator_status: Record<string, string>;
  rejection_reason: string | null;
  last_polled_at: Date | null; approved_at: Date | null;
  created_at: Date;
}
function toTemplate(r: RawTemplate): DltTemplate {
  return {
    id: r.id, entityId: r.entity_id, headerId: r.header_id,
    tenantId: r.tenant_id,
    dltTemplateId: r.dlt_template_id, templateType: r.template_type,
    body: r.body, status: r.status,
    operatorStatus: r.operator_status ?? {},
    rejectionReason: r.rejection_reason,
    lastPolledAt: r.last_polled_at?.toISOString() ?? null,
    approvedAt: r.approved_at?.toISOString() ?? null,
    createdAt: r.created_at.toISOString(),
  };
}
