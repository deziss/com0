// CSV column-mapping service.
//
// Bulk imports fail or produce junk when the CSV's column headers don't
// match Com0's canonical field names. This service does three things:
//
//   1. Saves named mapping templates per tenant so an operator can define
//      "Salesforce export" once and reuse it forever.
//   2. Auto-suggests the best saved template given an incoming CSV's
//      headers (Jaccard similarity over the header set — fast enough that
//      we run it inline before the upload starts).
//   3. Applies a mapping to a row preview (the first N rows of a CSV) so
//      the dashboard can show "this is what your import will look like"
//      before the user commits the bulk operation.
//
// We intentionally keep the mapping *simple*: a flat csvHeader → field
// string. Transforms ("phone:e164", "date:iso8601") are hints the bulk
// worker interprets; the mapper itself is dumb. The goal is reviewable,
// debuggable import configs, not a full ETL engine.

import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

// Canonical target fields for CONTACT imports.
const CONTACT_CANONICAL_FIELDS = new Set([
  'email', 'phone', 'firstName', 'lastName', 'fullName',
  'address.line1', 'address.line2', 'address.city', 'address.state',
  'address.postalCode', 'address.country',
  'timezone', 'language', 'tags', 'externalId', 'customAttributes',
]);

// For MESSAGE imports (bulk send from CSV).
const MESSAGE_CANONICAL_FIELDS = new Set([
  'to', 'toEmail', 'toPhone', 'channel', 'templateId',
  'templateVariables', 'idempotencyKey', 'scheduledAt', 'externalRef',
]);

// Common header aliases for auto-mapping. Keys are canonical fields;
// values are regexes that match common CSV column names (case-insensitive).
const ALIAS_PATTERNS: Record<string, RegExp> = {
  email:       /e[-_]?mail/i,
  phone:       /phone|mobile|cell|tel(ephone)?|msisdn/i,
  firstName:   /first[-_\s]?name|given[-_\s]?name|forename/i,
  lastName:    /last[-_\s]?name|surname|family[-_\s]?name/i,
  fullName:    /full[-_\s]?name|display[-_\s]?name|name$/i,
  externalId:  /external[-_\s]?id|customer[-_\s]?id|user[-_\s]?id|contact[-_\s]?id/i,
  timezone:    /tz|timezone|time[-_\s]?zone/i,
  language:    /lang(uage)?|locale/i,
  tags:        /tags?|labels?|categories/i,
  to:          /^to$|recipient|send[-_\s]?to/i,
  channel:     /channel|medium|via/i,
  templateId:  /template[-_\s]?id/i,
  scheduledAt: /schedule[d]?[-_\s]?(at|time)|send[-_\s]?(at|time)/i,
};

export type TargetType = 'CONTACT' | 'MESSAGE';

export interface CsvMapping {
  id: string;
  tenantId: string;
  projectId: string | null;
  name: string;
  targetType: TargetType;
  columnMap: Record<string, string>;
  sourceHeaders: string[];
  lastUsedAt: string | null;
  createdAt: string;
}

export interface ApplyResult {
  headers: string[];
  rows: Record<string, string>[];
  unmappedHeaders: string[];
  missingRequiredFields: string[];
}

@Injectable()
export class CsvMapperService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- CRUD --------------------------------------------------------

  async list(input: { tenantId: string; projectId?: string; targetType?: TargetType }): Promise<CsvMapping[]> {
    const params: unknown[] = [input.tenantId];
    const clauses: string[] = [];
    if (input.projectId) {
      params.push(input.projectId);
      clauses.push(`AND (project_id = $${params.length}::uuid OR project_id IS NULL)`);
    }
    if (input.targetType) {
      params.push(input.targetType);
      clauses.push(`AND target_type = $${params.length}`);
    }
    const rows = await this.prisma.$queryRawUnsafe<RawMapping[]>(
      `SELECT * FROM csv_mappings
       WHERE tenant_id = $1::uuid ${clauses.join(' ')}
       ORDER BY last_used_at DESC NULLS LAST, created_at DESC`,
      ...params,
    );
    return rows.map(toMapping);
  }

  async get(input: { tenantId: string; id: string }): Promise<CsvMapping> {
    const rows = await this.prisma.$queryRawUnsafe<RawMapping[]>(
      `SELECT * FROM csv_mappings WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      input.id,
      input.tenantId,
    );
    if (!rows.length) throw new NotFoundException('csv mapping not found');
    return toMapping(rows[0]);
  }

  async create(input: {
    tenantId: string;
    projectId?: string;
    name: string;
    targetType: TargetType;
    columnMap: Record<string, string>;
    sourceHeaders: string[];
    createdBy: string;
  }): Promise<CsvMapping> {
    validateColumnMap(input.targetType, input.columnMap);
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO csv_mappings
        (id, tenant_id, project_id, name, target_type, column_map,
         source_headers, created_by)
       VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6::jsonb, $7::text[], $8::uuid)`,
      id,
      input.tenantId,
      input.projectId ?? null,
      input.name,
      input.targetType,
      JSON.stringify(input.columnMap),
      input.sourceHeaders,
      input.createdBy,
    );
    return this.get({ tenantId: input.tenantId, id });
  }

  async update(input: {
    tenantId: string;
    id: string;
    name?: string;
    columnMap?: Record<string, string>;
  }): Promise<CsvMapping> {
    const current = await this.get({ tenantId: input.tenantId, id: input.id });
    const newColumnMap = input.columnMap ?? current.columnMap;
    const newName = input.name ?? current.name;
    if (input.columnMap) validateColumnMap(current.targetType, input.columnMap);
    await this.prisma.$executeRawUnsafe(
      `UPDATE csv_mappings SET name = $3, column_map = $4::jsonb WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      input.id,
      input.tenantId,
      newName,
      JSON.stringify(newColumnMap),
    );
    return this.get({ tenantId: input.tenantId, id: input.id });
  }

  async delete(input: { tenantId: string; id: string }): Promise<void> {
    const result = await this.prisma.$executeRawUnsafe(
      `DELETE FROM csv_mappings WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      input.id,
      input.tenantId,
    );
    if (result === 0) throw new NotFoundException('csv mapping not found');
  }

  // ---------- Validation --------------------------------------------------

  // Public wrapper so other services (contact-imports, bulk send) can
  // validate a caller-supplied map without going through create/update.
  // Throws BadRequestException on first invalid mapping.
  validate(targetType: TargetType, columnMap: Record<string, string>): void {
    validateColumnMap(targetType, columnMap);
  }

  // ---------- Inference ---------------------------------------------------

  // Given a list of CSV headers, suggest the best matching saved template
  // + an auto-inferred mapping for any headers not covered.
  async suggest(input: {
    tenantId: string;
    headers: string[];
    targetType: TargetType;
  }): Promise<{
    bestMatch: CsvMapping | null;
    similarity: number;
    inferredMap: Record<string, string>;
    unmapped: string[];
  }> {
    const saved = await this.list({ tenantId: input.tenantId, targetType: input.targetType });

    let bestMatch: CsvMapping | null = null;
    let bestScore = 0;
    for (const m of saved) {
      const score = jaccard(new Set(input.headers), new Set(m.sourceHeaders));
      if (score > bestScore) {
        bestScore = score;
        bestMatch = m;
      }
    }

    const inferredMap: Record<string, string> = {};
    if (bestMatch && bestScore > 0.5) {
      // Start from the saved template, but add auto-inferred mappings
      // for any headers the template didn't cover.
      Object.assign(inferredMap, bestMatch.columnMap);
    }
    for (const header of input.headers) {
      if (inferredMap[header]) continue;
      const canonical = inferByAlias(header);
      if (canonical) inferredMap[header] = canonical;
    }

    const unmapped = input.headers.filter((h) => !inferredMap[h]);
    return { bestMatch, similarity: bestScore, inferredMap, unmapped };
  }

  // ---------- Preview application -----------------------------------------

  // Takes the first N parsed CSV rows + a column map and returns the
  // transformed result. The bulk worker uses the same logic; showing it
  // at upload time prevents "imported 10k contacts with no email" mistakes.
  async preview(input: {
    tenantId: string;
    columnMap: Record<string, string>;
    targetType: TargetType;
    rows: Record<string, string>[];   // caller-parsed from CSV (header → value)
  }): Promise<ApplyResult> {
    const canonicalFields =
      input.targetType === 'CONTACT' ? CONTACT_CANONICAL_FIELDS : MESSAGE_CANONICAL_FIELDS;

    const allHeaders = Array.from(
      new Set(input.rows.flatMap((r) => Object.keys(r))),
    );
    const unmappedHeaders = allHeaders.filter(
      (h) => !input.columnMap[h] && !canonicalFields.has(h),
    );

    const transformed = input.rows.slice(0, 20).map((row) => {
      const out: Record<string, string> = {};
      for (const [csvHeader, value] of Object.entries(row)) {
        const canonical = input.columnMap[csvHeader] ?? csvHeader;
        out[canonical] = value;
      }
      return out;
    });

    const presentFields = new Set(transformed.flatMap((r) => Object.keys(r)));
    const requiredFields = input.targetType === 'CONTACT' ? ['email'] : ['to'];
    const missingRequiredFields = requiredFields.filter((f) => !presentFields.has(f));

    // bump last_used_at if this matches a saved mapping (best-effort).
    return {
      headers: Array.from(canonicalFields).filter((f) => presentFields.has(f)),
      rows: transformed,
      unmappedHeaders,
      missingRequiredFields,
    };
  }
}

// ---------- Helpers -------------------------------------------------------

function inferByAlias(header: string): string | undefined {
  for (const [field, pattern] of Object.entries(ALIAS_PATTERNS)) {
    if (pattern.test(header)) return field;
  }
  return undefined;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  let inter = 0;
  for (const v of a) if (b.has(v)) inter++;
  return inter / (a.size + b.size - inter);
}

function validateColumnMap(targetType: TargetType, map: Record<string, string>): void {
  const valid =
    targetType === 'CONTACT' ? CONTACT_CANONICAL_FIELDS : MESSAGE_CANONICAL_FIELDS;
  for (const [k, v] of Object.entries(map)) {
    const base = v.split(':')[0];     // strip ":e164" transform hints
    if (!valid.has(base)) {
      throw new BadRequestException(
        `"${k}" maps to unknown canonical field "${v}" for target type ${targetType}`,
      );
    }
  }
}

// ---------- Row mappers ---------------------------------------------------

interface RawMapping {
  id: string;
  tenant_id: string;
  project_id: string | null;
  name: string;
  target_type: TargetType;
  column_map: Record<string, string>;
  source_headers: string[];
  last_used_at: Date | null;
  created_at: Date;
}

function toMapping(r: RawMapping): CsvMapping {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    projectId: r.project_id,
    name: r.name,
    targetType: r.target_type,
    columnMap: r.column_map,
    sourceHeaders: r.source_headers,
    lastUsedAt: r.last_used_at?.toISOString() ?? null,
    createdAt: r.created_at.toISOString(),
  };
}
