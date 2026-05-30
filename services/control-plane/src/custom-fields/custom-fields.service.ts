// Per-project custom fields.
//
// We let projects extend the canonical built-in columns with their own
// domain fields ("subscription tier", "VIN", "policy number"). This
// service owns the *schema* — the type registry + validators. Values
// live in JSONB columns on the host resources (contacts.metadata,
// messages.metadata).
//
// Validation: `validate()` takes a values dict + resourceType and
// returns either {ok: true, normalized} or {ok: false, errors[]}.
// CSV import + form submission both call this before persisting so
// invalid values never reach the host table.

import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type ResourceType = 'CONTACT' | 'MESSAGE' | 'CONVERSATION' | 'TEMPLATE';
export type FieldKind =
  | 'STRING'
  | 'NUMBER'
  | 'BOOLEAN'
  | 'DATE'
  | 'EMAIL'
  | 'PHONE'
  | 'URL'
  | 'ENUM'
  | 'MULTI_ENUM'
  | 'JSON';

export interface CustomField {
  id: string;
  tenantId: string;
  projectId: string;
  resourceType: ResourceType;
  key: string;
  label: string;
  description: string | null;
  kind: FieldKind;
  constraints: Record<string, unknown>;
  required: boolean;
  indexed: boolean;
  pii: boolean;
  displayOrder: number;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ValidationResult {
  ok: boolean;
  normalized: Record<string, unknown>;
  errors: { key: string; message: string }[];
}

@Injectable()
export class CustomFieldsService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Schema CRUD ------------------------------------------------

  async create(input: {
    tenantId: string;
    projectId: string;
    resourceType: ResourceType;
    key: string;
    label: string;
    description?: string;
    kind: FieldKind;
    constraints?: Record<string, unknown>;
    required?: boolean;
    indexed?: boolean;
    pii?: boolean;
    displayOrder?: number;
    createdBy: string;
  }): Promise<CustomField> {
    if (!/^[a-z][a-z0-9_]{0,50}$/.test(input.key)) {
      throw new BadRequestException('key must be snake_case [a-z][a-z0-9_]*');
    }
    if ((input.kind === 'ENUM' || input.kind === 'MULTI_ENUM') &&
        !Array.isArray(input.constraints?.values)) {
      throw new BadRequestException(`${input.kind} requires constraints.values: string[]`);
    }
    const id = crypto.randomUUID();
    try {
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO custom_field_schemas
           (id, tenant_id, project_id, resource_type, key, label, description,
            kind, constraints, required, indexed, pii, display_order, created_by)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8,
                 COALESCE($9::jsonb, '{}'::jsonb),
                 COALESCE($10, FALSE), COALESCE($11, FALSE), COALESCE($12, FALSE),
                 COALESCE($13, 100), $14::uuid)`,
        id,
        input.tenantId,
        input.projectId,
        input.resourceType,
        input.key,
        input.label,
        input.description ?? null,
        input.kind,
        input.constraints ? JSON.stringify(input.constraints) : null,
        input.required,
        input.indexed,
        input.pii,
        input.displayOrder,
        input.createdBy,
      );
    } catch (err) {
      if (/unique/i.test((err as Error).message ?? '')) {
        throw new ConflictException(
          `field "${input.key}" already defined for this ${input.resourceType}`,
        );
      }
      throw err;
    }
    return (await this.get({ id, tenantId: input.tenantId }))!;
  }

  async list(input: {
    tenantId: string;
    projectId: string;
    resourceType?: ResourceType;
    includeArchived?: boolean;
  }): Promise<CustomField[]> {
    const params: unknown[] = [input.tenantId, input.projectId];
    const clauses: string[] = [];
    if (input.resourceType) {
      params.push(input.resourceType);
      clauses.push(`AND resource_type = $${params.length}`);
    }
    if (!input.includeArchived) clauses.push('AND archived = FALSE');
    const rows = await this.prisma.$queryRawUnsafe<RawField[]>(
      `SELECT * FROM custom_field_schemas
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid
         ${clauses.join(' ')}
       ORDER BY display_order, key`,
      ...params,
    );
    return rows.map(toField);
  }

  async get(input: { id: string; tenantId: string }): Promise<CustomField | null> {
    const [row] = await this.prisma.$queryRawUnsafe<RawField[]>(
      `SELECT * FROM custom_field_schemas
       WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      input.id,
      input.tenantId,
    );
    return row ? toField(row) : null;
  }

  async archive(input: { tenantId: string; id: string }): Promise<void> {
    const result = await this.prisma.$executeRawUnsafe(
      `UPDATE custom_field_schemas
       SET archived = TRUE, updated_at = now()
       WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      input.id,
      input.tenantId,
    );
    if (result === 0) throw new NotFoundException('field not found');
  }

  async restore(input: { tenantId: string; id: string }): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE custom_field_schemas
       SET archived = FALSE, updated_at = now()
       WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      input.id,
      input.tenantId,
    );
  }

  // ---------- Validation hot path ----------------------------------------

  async validate(input: {
    tenantId: string;
    projectId: string;
    resourceType: ResourceType;
    values: Record<string, unknown>;
  }): Promise<ValidationResult> {
    const fields = await this.list({
      tenantId: input.tenantId,
      projectId: input.projectId,
      resourceType: input.resourceType,
    });
    const normalized: Record<string, unknown> = {};
    const errors: { key: string; message: string }[] = [];

    for (const f of fields) {
      const raw = input.values[f.key];
      if (raw === undefined || raw === null || raw === '') {
        if (f.required) errors.push({ key: f.key, message: 'required' });
        continue;
      }
      const verdict = validateValue(f, raw);
      if (verdict.ok) {
        normalized[f.key] = verdict.value;
      } else {
        errors.push({ key: f.key, message: verdict.message });
      }
    }
    return { ok: errors.length === 0, normalized, errors };
  }

  // List of PII-flagged keys for the DSR module to know which fields to
  // include in export/delete sweeps.
  async piiKeysFor(input: {
    tenantId: string;
    projectId: string;
    resourceType: ResourceType;
  }): Promise<string[]> {
    type Row = { key: string };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT key FROM custom_field_schemas
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid
         AND resource_type = $3 AND pii = TRUE AND archived = FALSE`,
      input.tenantId,
      input.projectId,
      input.resourceType,
    );
    return rows.map((r) => r.key);
  }
}

// ---------- Per-kind validators -------------------------------------------

function validateValue(
  field: CustomField,
  raw: unknown,
): { ok: true; value: unknown } | { ok: false; message: string } {
  const c = field.constraints;
  switch (field.kind) {
    case 'STRING':
    case 'EMAIL':
    case 'PHONE':
    case 'URL': {
      if (typeof raw !== 'string') return { ok: false, message: 'must be a string' };
      const max = (c.maxLength as number) ?? 1000;
      if (raw.length > max) return { ok: false, message: `max length ${max}` };
      if (field.kind === 'EMAIL' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw)) {
        return { ok: false, message: 'invalid email' };
      }
      if (field.kind === 'URL' && !/^https?:\/\//.test(raw)) {
        return { ok: false, message: 'must be http(s) URL' };
      }
      if (field.kind === 'PHONE' && !/^\+?[1-9]\d{6,14}$/.test(raw.replace(/[\s-]/g, ''))) {
        return { ok: false, message: 'invalid phone (E.164)' };
      }
      if (typeof c.pattern === 'string') {
        try {
          if (!new RegExp(c.pattern).test(raw)) return { ok: false, message: 'pattern mismatch' };
        } catch {
          return { ok: false, message: 'invalid stored pattern' };
        }
      }
      return { ok: true, value: raw };
    }
    case 'NUMBER': {
      const n = typeof raw === 'string' ? Number(raw) : raw;
      if (typeof n !== 'number' || !Number.isFinite(n)) {
        return { ok: false, message: 'must be a number' };
      }
      if (typeof c.min === 'number' && n < c.min) return { ok: false, message: `min ${c.min}` };
      if (typeof c.max === 'number' && n > c.max) return { ok: false, message: `max ${c.max}` };
      return { ok: true, value: n };
    }
    case 'BOOLEAN': {
      if (typeof raw === 'boolean') return { ok: true, value: raw };
      if (raw === 'true' || raw === 'false') return { ok: true, value: raw === 'true' };
      return { ok: false, message: 'must be boolean' };
    }
    case 'DATE': {
      if (typeof raw !== 'string') return { ok: false, message: 'must be a date string' };
      const d = new Date(raw);
      if (Number.isNaN(d.getTime())) return { ok: false, message: 'invalid date' };
      return { ok: true, value: d.toISOString() };
    }
    case 'ENUM': {
      const allowed = (c.values as unknown[]) ?? [];
      if (!allowed.includes(raw)) {
        return { ok: false, message: `must be one of ${JSON.stringify(allowed)}` };
      }
      return { ok: true, value: raw };
    }
    case 'MULTI_ENUM': {
      if (!Array.isArray(raw)) return { ok: false, message: 'must be array' };
      const allowed = (c.values as unknown[]) ?? [];
      for (const v of raw) {
        if (!allowed.includes(v)) {
          return { ok: false, message: `"${v}" not in allowed values` };
        }
      }
      return { ok: true, value: raw };
    }
    case 'JSON': {
      if (typeof raw === 'string') {
        try {
          return { ok: true, value: JSON.parse(raw) };
        } catch {
          return { ok: false, message: 'invalid JSON' };
        }
      }
      return { ok: true, value: raw };
    }
  }
}

interface RawField {
  id: string;
  tenant_id: string;
  project_id: string;
  resource_type: ResourceType;
  key: string;
  label: string;
  description: string | null;
  kind: FieldKind;
  constraints: Record<string, unknown>;
  required: boolean;
  indexed: boolean;
  pii: boolean;
  display_order: number;
  archived: boolean;
  created_at: Date;
  updated_at: Date;
}

function toField(r: RawField): CustomField {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    projectId: r.project_id,
    resourceType: r.resource_type,
    key: r.key,
    label: r.label,
    description: r.description,
    kind: r.kind,
    constraints: r.constraints,
    required: r.required,
    indexed: r.indexed,
    pii: r.pii,
    displayOrder: r.display_order,
    archived: r.archived,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}
