// Template variable schema.
//
// Every template references variables — `{{firstName}}`, `{{order.total}}`,
// etc. Without a schema, the only way an operator finds out they
// shipped a misspelled variable is when their first send goes out with
// `Hi {{frist_name}}!` rendered as `Hi !`.
//
// This service maintains a per-template schema describing each variable:
// type, required-ness, example, default, and a regex format check. We
// auto-extract candidate variables from the template body so the
// operator can confirm + annotate rather than type from scratch.
//
// On send, the dispatcher validates the supplied data against the
// schema and refuses to dispatch if a required variable is missing.
//
// Schema is stored in `template_versions.variable_schema` on the latest
// version — JSONB array of VariableSpec objects.

import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';

export type VarType = 'string' | 'number' | 'boolean' | 'date' | 'url' | 'email' | 'phone';

export interface VariableSpec {
  name: string;
  type: VarType;
  required: boolean;
  description?: string;
  example?: string;
  defaultValue?: string;
  format?: string;
  enumValues?: string[];
}

export interface TemplateVariableSchema {
  templateId: string;
  variables: VariableSpec[];
  unresolved: string[];
  unused: string[];
}

interface VersionRow {
  version_id: string | null;
  variable_schema: unknown;
  variants_json: unknown;
}

@Injectable()
export class TemplateVariablesService {
  constructor(private readonly prisma: PrismaService) {}

  async getSchema(tenantId: string, templateId: string): Promise<TemplateVariableSchema> {
    const [row] = await this.prisma.$queryRawUnsafe<VersionRow[]>(
      `SELECT tv.id AS version_id, tv.variable_schema, tv.variants_json
       FROM message_templates mt
       LEFT JOIN template_versions tv ON tv.template_id = mt.id
       WHERE mt.id = $1 AND mt.tenant_id = $2 AND mt.deleted_at IS NULL
       ORDER BY tv.version DESC NULLS LAST
       LIMIT 1`,
      templateId,
      tenantId,
    );
    if (!row) throw new NotFoundException('template not found');

    const stored = (row.variable_schema ?? []) as VariableSpec[];
    const namesInBody = extractVariablesFromJson(row.variants_json);
    const knownNames = new Set(stored.map((v) => v.name));
    const inBodyNames = new Set(namesInBody);

    return {
      templateId,
      variables: stored,
      unresolved: namesInBody.filter((n) => !knownNames.has(n)),
      unused: stored.map((v) => v.name).filter((n) => !inBodyNames.has(n)),
    };
  }

  async saveSchema(
    tenantId: string,
    templateId: string,
    variables: VariableSpec[],
  ): Promise<TemplateVariableSchema> {
    this.validate(variables);

    const [row] = await this.prisma.$queryRawUnsafe<{ version_id: string | null }[]>(
      `SELECT tv.id AS version_id
       FROM message_templates mt
       LEFT JOIN template_versions tv ON tv.template_id = mt.id
       WHERE mt.id = $1 AND mt.tenant_id = $2 AND mt.deleted_at IS NULL
       ORDER BY tv.version DESC NULLS LAST
       LIMIT 1`,
      templateId,
      tenantId,
    );
    if (!row) throw new NotFoundException('template not found');
    if (!row.version_id) {
      throw new BadRequestException('template has no versions; publish a version first');
    }

    await this.prisma.$executeRawUnsafe(
      `UPDATE template_versions SET variable_schema = $2::jsonb WHERE id = $1`,
      row.version_id,
      JSON.stringify(variables),
    );
    return this.getSchema(tenantId, templateId);
  }

  async inferCandidates(
    tenantId: string,
    templateId: string,
  ): Promise<{ candidates: VariableSpec[]; existing: Set<string> }> {
    const [row] = await this.prisma.$queryRawUnsafe<VersionRow[]>(
      `SELECT tv.id AS version_id, tv.variable_schema, tv.variants_json
       FROM message_templates mt
       LEFT JOIN template_versions tv ON tv.template_id = mt.id
       WHERE mt.id = $1 AND mt.tenant_id = $2 AND mt.deleted_at IS NULL
       ORDER BY tv.version DESC NULLS LAST
       LIMIT 1`,
      templateId,
      tenantId,
    );
    if (!row) throw new NotFoundException('template not found');

    const stored = (row.variable_schema ?? []) as VariableSpec[];
    const known = new Set(stored.map((v) => v.name));
    const inBody = extractVariablesFromJson(row.variants_json);

    const candidates = inBody
      .filter((n) => !known.has(n))
      .map<VariableSpec>((name) => ({
        name,
        type: inferType(name),
        required: true,
        description: '',
        example: exampleFor(name),
      }));
    return { candidates, existing: known };
  }

  validatePayload(
    schema: VariableSpec[],
    payload: Record<string, unknown>,
  ): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const spec of schema) {
      const raw = payload[spec.name];
      if ((raw === undefined || raw === null || raw === '') && spec.defaultValue !== undefined) {
        out[spec.name] = spec.defaultValue;
        continue;
      }
      if (raw === undefined || raw === null || raw === '') {
        if (spec.required) {
          throw new BadRequestException(`missing required variable: ${spec.name}`);
        }
        continue;
      }
      out[spec.name] = this.coerceAndValidate(spec, raw);
    }
    return out;
  }

  private coerceAndValidate(spec: VariableSpec, raw: unknown): unknown {
    const value = String(raw);
    switch (spec.type) {
      case 'string':
        if (spec.format && !new RegExp(spec.format).test(value)) {
          throw new BadRequestException(`variable ${spec.name} fails format check`);
        }
        if (spec.enumValues && !spec.enumValues.includes(value)) {
          throw new BadRequestException(
            `variable ${spec.name} must be one of: ${spec.enumValues.join(', ')}`,
          );
        }
        return value;
      case 'number': {
        const n = Number(value);
        if (!Number.isFinite(n)) {
          throw new BadRequestException(`variable ${spec.name} must be numeric`);
        }
        return n;
      }
      case 'boolean':
        return value === 'true' || value === '1' || value === 'yes';
      case 'date': {
        const d = new Date(value);
        if (Number.isNaN(d.getTime())) {
          throw new BadRequestException(`variable ${spec.name} must be a valid date`);
        }
        return d.toISOString();
      }
      case 'url':
        if (!/^https?:\/\/.+/.test(value)) {
          throw new BadRequestException(`variable ${spec.name} must be an http(s) URL`);
        }
        return value;
      case 'email':
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value)) {
          throw new BadRequestException(`variable ${spec.name} must be a valid email`);
        }
        return value;
      case 'phone':
        if (!/^\+\d{8,15}$/.test(value)) {
          throw new BadRequestException(`variable ${spec.name} must be E.164 (+1...)`);
        }
        return value;
    }
  }

  private validate(variables: VariableSpec[]): void {
    const seen = new Set<string>();
    for (const v of variables) {
      if (!/^[a-zA-Z_][a-zA-Z0-9_.]*$/.test(v.name)) {
        throw new BadRequestException(
          `invalid variable name "${v.name}" — must match /^[a-zA-Z_][a-zA-Z0-9_.]*$/`,
        );
      }
      if (seen.has(v.name)) {
        throw new BadRequestException(`duplicate variable: ${v.name}`);
      }
      seen.add(v.name);
      if (v.format) {
        try {
          new RegExp(v.format);
        } catch {
          throw new BadRequestException(`variable ${v.name}: format is not a valid regex`);
        }
      }
    }
  }
}

// ---------- Helpers --------------------------------------------------------

// Extract {{variable}} names from the serialized variants_json blob.
// Handles dot paths like {{order.total}} as a single variable name.
function extractVariablesFromJson(variantsJson: unknown): string[] {
  const str = JSON.stringify(variantsJson ?? {});
  const re = /\{\{\s*([a-zA-Z_][a-zA-Z0-9_.]*)\s*\}\}/g;
  const out = new Set<string>();
  let m: RegExpExecArray | null;
  while ((m = re.exec(str)) !== null) out.add(m[1]!);
  return Array.from(out).sort();
}

function inferType(name: string): VarType {
  const lower = name.toLowerCase();
  if (/email/.test(lower)) return 'email';
  if (/(phone|mobile|tel)/.test(lower)) return 'phone';
  if (/(url|link|href)/.test(lower)) return 'url';
  if (/(count|qty|amount|total|price|age)/.test(lower)) return 'number';
  if (/(at|on|date|time)$/.test(lower)) return 'date';
  if (/^(is|has|should)/.test(lower)) return 'boolean';
  return 'string';
}

function exampleFor(name: string): string {
  const lower = name.toLowerCase();
  if (/first.?name/.test(lower)) return 'Alex';
  if (/last.?name/.test(lower)) return 'Doe';
  if (/email/.test(lower)) return 'alex@example.com';
  if (/(phone|mobile)/.test(lower)) return '+15555550123';
  if (/order.*id/.test(lower)) return 'ORD-12345';
  if (/total|amount/.test(lower)) return '49.99';
  return '';
}
