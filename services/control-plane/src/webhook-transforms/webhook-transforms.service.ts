// Webhook event transformations — Svix-class outbound pipeline.
//
// The webhook-pump service calls `apply()` for every outbound delivery,
// finds the matching transforms (event-type + webhook-id pinning + tenant
// scope), applies them in order, and either delivers the transformed
// body or drops the event if the filter rejected it.
//
// Transform spec shape:
//
//   { renamePaths: {"data.contact.id": "recipientId"},
//     dropPaths:   ["data.body"],
//     setLiterals: {"data.provider": "TWILIO_US"},
//     templateJson: { "$type": "$.type", "recipient": "$.data.contact.id" } }
//
// One-of: either map-mode (rename/drop/setLiterals) OR template-mode
// (full JSON template applied to the event). We don't run user-supplied
// JS here — it's not worth the sandbox surface area; the DSL covers
// 95% of asks and the remainder can subscribe to raw events and write
// their own glue.
//
// Filter expression is a tiny boolean expression:
//   "data.amount > 100 && data.contact.country == 'US'"
// Parsed and evaluated by `evalFilter()`. Anything more complex than
// numeric/string comparisons + boolean glue: reject at parse.

import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type VersionStatus = 'DRAFT' | 'APPLIED' | 'ARCHIVED';

export interface WebhookTransform {
  id: string;
  tenantId: string;
  projectId: string;
  webhookId: string | null;
  name: string;
  description: string | null;
  eventTypes: string[];
  activeVersionId: string | null;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface WebhookTransformVersion {
  id: string;
  transformId: string;
  version: number;
  filterExpr: string | null;
  transformSpec: Record<string, unknown>;
  status: VersionStatus;
  sampleResult: unknown | null;
  notes: string | null;
  appliedAt: string | null;
  createdAt: string;
}

export interface ApplyResult {
  outcome: 'kept' | 'dropped' | 'errored';
  body?: unknown;
  error?: string;
  versionId?: string;
}

@Injectable()
export class WebhookTransformsService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Transform CRUD ---------------------------------------------

  async list(tenantId: string, projectId: string): Promise<WebhookTransform[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawTransform[]>(
      `SELECT * FROM webhook_transforms
        WHERE tenant_id = $1::uuid AND project_id = $2::uuid
        ORDER BY name ASC`,
      tenantId, projectId,
    );
    return rows.map(toTransform);
  }

  async get(tenantId: string, id: string): Promise<WebhookTransform> {
    const rows = await this.prisma.$queryRawUnsafe<RawTransform[]>(
      `SELECT * FROM webhook_transforms WHERE tenant_id = $1::uuid AND id = $2::uuid`,
      tenantId, id,
    );
    if (!rows.length) throw new NotFoundException(`transform ${id} not found`);
    return toTransform(rows[0]);
  }

  async create(tenantId: string, projectId: string, input: {
    name: string;
    description?: string;
    webhookId?: string;
    eventTypes?: string[];
  }): Promise<WebhookTransform> {
    const id = crypto.randomUUID();
    try {
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO webhook_transforms
          (id, tenant_id, project_id, webhook_id, name, description, event_types)
         VALUES ($1::uuid,$2::uuid,$3::uuid,$4,$5,$6,$7::text[])`,
        id, tenantId, projectId, input.webhookId ?? null,
        input.name, input.description ?? null,
        input.eventTypes ?? [],
      );
    } catch (err: any) {
      if (/duplicate/i.test(String(err?.message))) {
        throw new ConflictException(`transform "${input.name}" already exists`);
      }
      throw err;
    }
    return this.get(tenantId, id);
  }

  async setEnabled(tenantId: string, id: string, enabled: boolean): Promise<void> {
    await this.get(tenantId, id);
    await this.prisma.$executeRawUnsafe(
      `UPDATE webhook_transforms SET enabled = $1, updated_at = now()
        WHERE id = $2::uuid`,
      enabled, id,
    );
  }

  async delete(tenantId: string, id: string): Promise<void> {
    const result = await this.prisma.$executeRawUnsafe(
      `DELETE FROM webhook_transforms WHERE tenant_id = $1::uuid AND id = $2::uuid`,
      tenantId, id,
    );
    if (result === 0) throw new NotFoundException(`transform ${id} not found`);
  }

  // ---------- Versions ----------------------------------------------------

  async createDraft(transformId: string, input: {
    filterExpr?: string;
    transformSpec: Record<string, unknown>;
    notes?: string;
    createdBy?: string;
  }): Promise<WebhookTransformVersion> {
    validateSpec(input.transformSpec);
    if (input.filterExpr) parseFilter(input.filterExpr);
    const [next] = await this.prisma.$queryRawUnsafe<{ next: number }[]>(
      `SELECT COALESCE(MAX(version), 0) + 1 AS next
         FROM webhook_transform_versions WHERE transform_id = $1::uuid`,
      transformId,
    );
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO webhook_transform_versions
        (id, transform_id, version, filter_expr, transform_spec, notes, created_by)
       VALUES ($1::uuid, $2::uuid, $3, $4, $5::jsonb, $6, $7)`,
      id, transformId, next.next,
      input.filterExpr ?? null,
      JSON.stringify(input.transformSpec),
      input.notes ?? null, input.createdBy ?? null,
    );
    return this.getVersion(id);
  }

  async getVersion(id: string): Promise<WebhookTransformVersion> {
    const rows = await this.prisma.$queryRawUnsafe<RawVersion[]>(
      `SELECT * FROM webhook_transform_versions WHERE id = $1::uuid`, id,
    );
    if (!rows.length) throw new NotFoundException(`version ${id} not found`);
    return toVersion(rows[0]);
  }

  async listVersions(transformId: string): Promise<WebhookTransformVersion[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawVersion[]>(
      `SELECT * FROM webhook_transform_versions WHERE transform_id = $1::uuid
        ORDER BY version DESC`,
      transformId,
    );
    return rows.map(toVersion);
  }

  async applyVersion(transformId: string, versionId: string): Promise<WebhookTransformVersion> {
    const v = await this.getVersion(versionId);
    if (v.transformId !== transformId) {
      throw new BadRequestException(`version ${versionId} does not belong to transform`);
    }
    if (v.status === 'ARCHIVED') {
      throw new BadRequestException('cannot apply an ARCHIVED version');
    }
    await this.prisma.$executeRawUnsafe(
      `UPDATE webhook_transform_versions
         SET status = 'ARCHIVED'
       WHERE transform_id = $1::uuid AND status = 'APPLIED'`,
      transformId,
    );
    await this.prisma.$executeRawUnsafe(
      `UPDATE webhook_transform_versions
         SET status = 'APPLIED', applied_at = now()
       WHERE id = $1::uuid`,
      versionId,
    );
    await this.prisma.$executeRawUnsafe(
      `UPDATE webhook_transforms
         SET active_version_id = $1::uuid, updated_at = now()
       WHERE id = $2::uuid`,
      versionId, transformId,
    );
    return this.getVersion(versionId);
  }

  // ---------- Apply (called by webhook-pump on every delivery) -----------

  async apply(input: {
    tenantId: string;
    projectId: string;
    webhookId?: string;
    eventType: string;
    body: Record<string, unknown>;
  }): Promise<ApplyResult> {
    const transforms = await this.prisma.$queryRawUnsafe<RawTransform[]>(
      `SELECT * FROM webhook_transforms
        WHERE tenant_id = $1::uuid AND project_id = $2::uuid
          AND enabled = TRUE
          AND active_version_id IS NOT NULL
          AND (webhook_id = $3::uuid OR webhook_id IS NULL)
          AND (event_types = '{}' OR $4 = ANY(event_types))
        ORDER BY (webhook_id IS NOT NULL) DESC, name ASC`,
      input.tenantId, input.projectId,
      input.webhookId ?? input.tenantId, // fallback dummy that won't match any uuid
      input.eventType,
    );

    let body: any = input.body;
    let lastVersionId: string | undefined;

    for (const t of transforms) {
      const v = await this.getVersion(t.active_version_id!);
      lastVersionId = v.id;
      try {
        if (v.filterExpr && !evalFilter(v.filterExpr, body)) {
          await this.recordApplication(input.tenantId, t.id, v.id, input.eventType, 'dropped');
          return { outcome: 'dropped', versionId: v.id };
        }
        body = applySpec(v.transformSpec as any, body);
        await this.recordApplication(input.tenantId, t.id, v.id, input.eventType, 'kept');
      } catch (err: any) {
        await this.recordApplication(input.tenantId, t.id, v.id, input.eventType, 'errored', String(err?.message ?? err));
        return { outcome: 'errored', error: String(err?.message ?? err), versionId: v.id };
      }
    }
    return { outcome: 'kept', body, versionId: lastVersionId };
  }

  // ---------- Sample-test in dashboard -----------------------------------

  testApply(spec: Record<string, unknown>, filterExpr: string | undefined, body: Record<string, unknown>): ApplyResult {
    validateSpec(spec);
    if (filterExpr) parseFilter(filterExpr);
    try {
      if (filterExpr && !evalFilter(filterExpr, body)) return { outcome: 'dropped' };
      const transformed = applySpec(spec as any, body);
      return { outcome: 'kept', body: transformed };
    } catch (err: any) {
      return { outcome: 'errored', error: String(err?.message ?? err) };
    }
  }

  // ---------- Internal ---------------------------------------------------

  private async recordApplication(
    tenantId: string, transformId: string, versionId: string,
    eventType: string, outcome: 'kept' | 'dropped' | 'errored', error?: string,
  ): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO webhook_transform_applications
        (id, tenant_id, transform_id, version_id, event_type, outcome, error)
       VALUES (gen_random_uuid(), $1::uuid, $2::uuid, $3::uuid, $4, $5, $6)`,
      tenantId, transformId, versionId, eventType, outcome, error ?? null,
    );
  }
}

// ---------- Spec validation & application -------------------------------

const SPEC_KEYS = new Set(['renamePaths', 'dropPaths', 'setLiterals', 'templateJson']);

function validateSpec(spec: Record<string, unknown>): void {
  if (typeof spec !== 'object' || spec == null) {
    throw new BadRequestException('transformSpec must be an object');
  }
  for (const key of Object.keys(spec)) {
    if (!SPEC_KEYS.has(key)) {
      throw new BadRequestException(`unknown transformSpec key: ${key}`);
    }
  }
  const hasMap = 'renamePaths' in spec || 'dropPaths' in spec || 'setLiterals' in spec;
  const hasTpl = 'templateJson' in spec;
  if (hasMap && hasTpl) {
    throw new BadRequestException('use either map-mode (rename/drop/set) OR templateJson, not both');
  }
}

function applySpec(spec: any, body: any): any {
  if (spec.templateJson) {
    return resolveTemplate(spec.templateJson, body);
  }
  let out = deepClone(body);
  for (const [from, to] of Object.entries((spec.renamePaths ?? {}) as Record<string, string>)) {
    const v = getPath(out, from);
    if (v !== undefined) {
      delPath(out, from);
      setPath(out, to, v);
    }
  }
  for (const p of (spec.dropPaths ?? []) as string[]) {
    delPath(out, p);
  }
  for (const [p, v] of Object.entries((spec.setLiterals ?? {}) as Record<string, unknown>)) {
    setPath(out, p, v);
  }
  return out;
}

function resolveTemplate(tpl: any, body: any): any {
  if (Array.isArray(tpl)) return tpl.map((x) => resolveTemplate(x, body));
  if (typeof tpl === 'object' && tpl != null) {
    const out: any = {};
    for (const [k, v] of Object.entries(tpl)) out[k] = resolveTemplate(v, body);
    return out;
  }
  if (typeof tpl === 'string' && tpl.startsWith('$.')) {
    return getPath(body, tpl.slice(2));
  }
  return tpl;
}

function getPath(obj: any, path: string): any {
  return path.split('.').reduce<any>((acc, k) => (acc == null ? acc : acc[k]), obj);
}
function setPath(obj: any, path: string, value: any): void {
  const parts = path.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const k = parts[i];
    if (typeof cur[k] !== 'object' || cur[k] == null) cur[k] = {};
    cur = cur[k];
  }
  cur[parts[parts.length - 1]] = value;
}
function delPath(obj: any, path: string): void {
  const parts = path.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    cur = cur?.[parts[i]];
    if (cur == null) return;
  }
  delete cur[parts[parts.length - 1]];
}
function deepClone<T>(x: T): T {
  return JSON.parse(JSON.stringify(x));
}

// ---------- Filter parser/evaluator -------------------------------------

// Grammar: <expr> := <cmp> (('&&' | '||') <cmp>)*
//          <cmp>  := <path> <op> <literal>
//          <op>   := '==' | '!=' | '>' | '<' | '>=' | '<='
//          <literal> := number | quoted-string | 'true' | 'false' | 'null'

const TOKEN_RE = /\s*([A-Za-z_][\w.]*|"[^"]*"|'[^']*'|>=|<=|==|!=|>|<|&&|\|\||true|false|null|-?\d+(?:\.\d+)?)/y;

function parseFilter(expr: string): Array<{ left: string; op: string; right: any; conj: string }> {
  const tokens: string[] = [];
  TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TOKEN_RE.exec(expr)) != null) {
    tokens.push(m[1]);
    TOKEN_RE.lastIndex = m.index + m[0].length;
  }
  if (TOKEN_RE.lastIndex !== expr.length) {
    throw new BadRequestException(`filter parse error at offset ${TOKEN_RE.lastIndex}: ${expr.slice(TOKEN_RE.lastIndex)}`);
  }
  const ops = new Set(['==', '!=', '>', '<', '>=', '<=']);
  const conj = new Set(['&&', '||']);
  const out: Array<{ left: string; op: string; right: any; conj: string }> = [];
  let i = 0;
  let lastConj = '&&';
  while (i < tokens.length) {
    const left = tokens[i++];
    const op = tokens[i++];
    const rightTok = tokens[i++];
    if (!ops.has(op)) throw new BadRequestException(`expected comparison op, got ${op}`);
    if (rightTok == null) throw new BadRequestException(`missing right-hand side`);
    let right: any;
    if (rightTok === 'true') right = true;
    else if (rightTok === 'false') right = false;
    else if (rightTok === 'null') right = null;
    else if (/^-?\d+(?:\.\d+)?$/.test(rightTok)) right = Number(rightTok);
    else if (/^["'].*["']$/.test(rightTok)) right = rightTok.slice(1, -1);
    else throw new BadRequestException(`invalid literal: ${rightTok}`);
    out.push({ left, op, right, conj: lastConj });
    if (i < tokens.length) {
      const c = tokens[i++];
      if (!conj.has(c)) throw new BadRequestException(`expected && or ||, got ${c}`);
      lastConj = c;
    }
  }
  return out;
}

function evalFilter(expr: string, body: any): boolean {
  const clauses = parseFilter(expr);
  let result = true;
  for (let i = 0; i < clauses.length; i++) {
    const c = clauses[i];
    const lhs = getPath(body, c.left);
    let cmp: boolean;
    switch (c.op) {
      case '==': cmp = lhs === c.right; break;
      case '!=': cmp = lhs !== c.right; break;
      case '>':  cmp = (lhs as any) > c.right; break;
      case '<':  cmp = (lhs as any) < c.right; break;
      case '>=': cmp = (lhs as any) >= c.right; break;
      case '<=': cmp = (lhs as any) <= c.right; break;
      default: cmp = false;
    }
    if (i === 0) result = cmp;
    else if (c.conj === '&&') result = result && cmp;
    else result = result || cmp;
  }
  return result;
}

// ---------- Row mappers --------------------------------------------------

interface RawTransform {
  id: string; tenant_id: string; project_id: string;
  webhook_id: string | null; name: string; description: string | null;
  event_types: string[]; active_version_id: string | null;
  enabled: boolean; created_at: Date; updated_at: Date;
}
function toTransform(r: RawTransform): WebhookTransform {
  return {
    id: r.id, tenantId: r.tenant_id, projectId: r.project_id,
    webhookId: r.webhook_id, name: r.name, description: r.description,
    eventTypes: r.event_types ?? [],
    activeVersionId: r.active_version_id, enabled: r.enabled,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

interface RawVersion {
  id: string; transform_id: string; version: number;
  filter_expr: string | null;
  transform_spec: Record<string, unknown>;
  status: VersionStatus;
  sample_result: unknown | null;
  notes: string | null;
  applied_at: Date | null; created_at: Date;
}
function toVersion(r: RawVersion): WebhookTransformVersion {
  return {
    id: r.id, transformId: r.transform_id, version: r.version,
    filterExpr: r.filter_expr, transformSpec: r.transform_spec,
    status: r.status,
    sampleResult: r.sample_result, notes: r.notes,
    appliedAt: r.applied_at?.toISOString() ?? null,
    createdAt: r.created_at.toISOString(),
  };
}
