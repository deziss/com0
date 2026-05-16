// Smart segments — natural-language → safe contact filter.
//
// "Send to users who churned in the last 30 days and prefer SMS" is the
// motivating example from the plan. We translate the NL phrase into a
// constrained intermediate JSON ("filter DSL") that we then compile to
// a parameterised SQL WHERE fragment. We deliberately do NOT let the LLM
// emit raw SQL:
//
//   • Prompt-injection turns into a tenant breach if it does.
//   • Audit + replay are useless if the SQL changes shape per call.
//   • Cost calc + caching are easier if the DSL is the contract.
//
// The DSL is small on purpose:
//
//   { all: [ <clause>, … ] }       // AND
//   { any: [ <clause>, … ] }       // OR
//   { not: <clause> }
//   { attribute: { name: "tier", op: "eq", value: "VIP" } }
//   { consent: { channel: "SMS", granted: true } }
//   { activity: { kind: "DELIVERED" | "OPENED" | "CLICKED",
//                 channel?: ChannelKind,
//                 within: { days: 30 } } }
//   { activity_negate: same shape }    // "did NOT do X"
//
// The compiler walks the DSL and builds a parameterised SQL string + params
// array. $1 and $2 are always tenant_id and project_id; additional params
// are pushed as the DSL compiles.

import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';

export type ChannelKind = 'EMAIL' | 'SMS' | 'WHATSAPP' | 'PUSH' | 'VOICE' | 'RCS';

export type Clause =
  | { all: Clause[] }
  | { any: Clause[] }
  | { not: Clause }
  | {
      attribute: {
        name: string;
        op: 'eq' | 'neq' | 'in' | 'gt' | 'lt' | 'gte' | 'lte' | 'contains';
        value: string | number | boolean | string[];
      };
    }
  | { consent: { channel: ChannelKind; granted: boolean } }
  | {
      activity: {
        kind: 'DELIVERED' | 'OPENED' | 'CLICKED' | 'FAILED' | 'BOUNCED' | 'COMPLAINED';
        channel?: ChannelKind;
        within: { days: number };
      };
    }
  | {
      activity_negate: {
        kind: 'DELIVERED' | 'OPENED' | 'CLICKED';
        channel?: ChannelKind;
        within: { days: number };
      };
    };

export interface CompiledSegment {
  filterDsl: Clause;
  preview: string;
  count: number | null;
  sampleContactIds: string[];
}

const ATTRIBUTE_ALLOWLIST = new Set([
  'tier',
  'plan',
  'country',
  'locale',
  'firstName',
  'lastName',
  'email',
  'phoneE164',
  'lifecycleStage',
  'source',
]);

const DIRECT_COL: Record<string, string> = {
  firstName: 'first_name',
  lastName: 'last_name',
  email: 'email',
  phoneE164: 'phone_e164',
  locale: 'locale',
};

@Injectable()
export class SegmentsService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- NL → DSL via the AI plane ----------------------------------

  async fromNaturalLanguage(input: {
    tenantId: string;
    projectId: string;
    phrase: string;
  }): Promise<CompiledSegment> {
    const dsl = await this.translate(input.phrase);
    return this.compile({ tenantId: input.tenantId, projectId: input.projectId, dsl });
  }

  // ---------- DSL → preview + count + samples ---------------------------

  async compile(input: {
    tenantId: string;
    projectId: string;
    dsl: Clause;
  }): Promise<CompiledSegment> {
    this.validate(input.dsl);

    // params[0] = tenantId ($1), params[1] = projectId ($2).
    // compileDslToSql pushes further params starting at $3.
    const params: unknown[] = [input.tenantId, input.projectId];
    const whereSql = await this.compileDslToSql(input.tenantId, input.projectId, input.dsl, params);

    const [countRows, samples] = await Promise.all([
      this.prisma.$queryRawUnsafe<[{ count: string }]>(
        `SELECT COUNT(*) AS count FROM contacts
         WHERE tenant_id = $1 AND project_id = $2 AND deleted_at IS NULL
           AND ${whereSql}`,
        ...params,
      ),
      this.prisma.$queryRawUnsafe<{ id: string }[]>(
        `SELECT id FROM contacts
         WHERE tenant_id = $1 AND project_id = $2 AND deleted_at IS NULL
           AND ${whereSql}
         LIMIT 25`,
        ...params,
      ),
    ]);

    return {
      filterDsl: input.dsl,
      preview: humanize(input.dsl),
      count: Number(countRows[0].count),
      sampleContactIds: samples.map((c) => c.id),
    };
  }

  // ---------- DSL → SQL WHERE fragment -----------------------------------
  // Sequential iteration (no Promise.all) to keep param indices deterministic.

  private async compileDslToSql(
    tenantId: string,
    projectId: string,
    clause: Clause,
    params: unknown[],
  ): Promise<string> {
    if ('all' in clause) {
      if (clause.all.length === 0) return 'TRUE';
      const parts: string[] = [];
      for (const c of clause.all) {
        parts.push(await this.compileDslToSql(tenantId, projectId, c, params));
      }
      return `(${parts.join(' AND ')})`;
    }
    if ('any' in clause) {
      if (clause.any.length === 0) return 'FALSE';
      const parts: string[] = [];
      for (const c of clause.any) {
        parts.push(await this.compileDslToSql(tenantId, projectId, c, params));
      }
      return `(${parts.join(' OR ')})`;
    }
    if ('not' in clause) {
      return `NOT (${await this.compileDslToSql(tenantId, projectId, clause.not, params)})`;
    }
    if ('attribute' in clause) {
      const a = clause.attribute;
      if (!ATTRIBUTE_ALLOWLIST.has(a.name)) {
        throw new BadRequestException(`unknown attribute: ${a.name}`);
      }
      const col = DIRECT_COL[a.name];
      if (col) {
        params.push(a.value);
        const pN = `$${params.length}`;
        if (a.op === 'in') return `${col} = ANY(${pN})`;
        if (a.op === 'contains') return `${col} ILIKE ${pN}`;
        const ops: Record<string, string> = { eq: '=', neq: '!=', gt: '>', lt: '<', gte: '>=', lte: '<=' };
        return `${col} ${ops[a.op] ?? '='} ${pN}`;
      }
      // JSONB attribute
      if (a.op === 'eq') {
        params.push(String(a.value));
        return `attributes->>'${a.name}' = $${params.length}`;
      }
      if (a.op === 'neq') {
        params.push(String(a.value));
        return `attributes->>'${a.name}' != $${params.length}`;
      }
      if (a.op === 'contains') {
        params.push(String(a.value));
        return `attributes->>'${a.name}' ILIKE $${params.length}`;
      }
      if (a.op === 'in') {
        params.push(a.value);
        return `attributes->>'${a.name}' = ANY($${params.length})`;
      }
      // numeric: gt, lt, gte, lte
      params.push(Number(a.value));
      const ops: Record<string, string> = { gt: '>', lt: '<', gte: '>=', lte: '<=' };
      return `(attributes->>'${a.name}')::numeric ${ops[a.op] ?? '>'} $${params.length}`;
    }
    if ('consent' in clause) {
      const sign = clause.consent.granted ? '' : 'NOT ';
      params.push(clause.consent.channel);
      const pN = `$${params.length}`;
      return (
        `${sign}EXISTS (` +
        `SELECT 1 FROM consent_state cs ` +
        `JOIN consent_definitions cd ON cd.id = cs.definition_id ` +
        `WHERE cs.contact_id = contacts.id AND cd.project_id = $2 ` +
        `AND cd.channel = ${pN} AND cd.is_current = TRUE ` +
        `AND cs.consent_given = TRUE)`
      );
    }
    if ('activity' in clause) {
      const ids = await this.contactIdsWithActivity(tenantId, projectId, clause.activity);
      if (ids.length === 0) return 'FALSE';
      params.push(ids);
      return `id = ANY($${params.length})`;
    }
    if ('activity_negate' in clause) {
      const ids = await this.contactIdsWithActivity(tenantId, projectId, clause.activity_negate);
      if (ids.length === 0) return 'TRUE';
      params.push(ids);
      return `id != ALL($${params.length})`;
    }
    throw new BadRequestException('unsupported clause shape');
  }

  private async contactIdsWithActivity(
    tenantId: string,
    projectId: string,
    spec: { kind: string; channel?: string; within: { days: number } },
  ): Promise<string[]> {
    const days = Math.min(Math.max(spec.within.days, 1), 365);
    const qParams: unknown[] = [tenantId, projectId, spec.kind, days];
    let channelFilter = '';
    if (spec.channel) {
      qParams.push(spec.channel);
      channelFilter = `AND m.channel = $${qParams.length}`;
    }
    const rows = await this.prisma.$queryRawUnsafe<{ contact_id: string }[]>(
      `SELECT DISTINCT m.contact_id
       FROM message_events e
       JOIN messages m ON m.id = e.message_id
       WHERE m.tenant_id = $1
         AND m.project_id = $2
         AND e.kind = $3
         AND e.occurred_at > now() - ($4::int * interval '1 day')
         ${channelFilter}
         AND m.contact_id IS NOT NULL`,
      ...qParams,
    );
    return rows.map((r) => r.contact_id);
  }

  // ---------- DSL validation ----------------------------------------------

  private validate(clause: Clause, depth = 0): void {
    if (depth > 8) throw new BadRequestException('segment expression too deep');
    if ('all' in clause) { for (const c of clause.all) this.validate(c, depth + 1); return; }
    if ('any' in clause) { for (const c of clause.any) this.validate(c, depth + 1); return; }
    if ('not' in clause) { this.validate(clause.not, depth + 1); }
  }

  // ---------- AI plane bridge ---------------------------------------------

  private async translate(phrase: string): Promise<Clause> {
    if (!phrase.trim()) throw new BadRequestException('phrase is required');
    try {
      const url = `${process.env.AI_PLANE_URL ?? 'http://ai-agents:8080'}/segments/translate`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phrase, dslVersion: 1 }),
      });
      if (!res.ok) throw new Error(`AI plane returned ${res.status}`);
      const out = (await res.json()) as { dsl: Clause };
      return out.dsl;
    } catch {
      return heuristicTranslate(phrase);
    }
  }
}

// ---------- Helpers --------------------------------------------------------

function humanize(clause: Clause, depth = 0): string {
  if ('all' in clause) return clause.all.map((c) => humanize(c, depth + 1)).join(' AND ');
  if ('any' in clause) return '(' + clause.any.map((c) => humanize(c, depth + 1)).join(' OR ') + ')';
  if ('not' in clause) return 'NOT (' + humanize(clause.not, depth + 1) + ')';
  if ('attribute' in clause) {
    const a = clause.attribute;
    return `${a.name} ${a.op} ${JSON.stringify(a.value)}`;
  }
  if ('consent' in clause) {
    return `${clause.consent.granted ? 'has' : 'does NOT have'} consent for ${clause.consent.channel}`;
  }
  if ('activity' in clause) {
    const a = clause.activity;
    return `${a.kind.toLowerCase()} ${a.channel ? `on ${a.channel} ` : ''}within ${a.within.days}d`;
  }
  if ('activity_negate' in clause) {
    const a = clause.activity_negate;
    return `did NOT ${a.kind.toLowerCase()} ${a.channel ? `on ${a.channel} ` : ''}within ${a.within.days}d`;
  }
  return '?';
}

function heuristicTranslate(phrase: string): Clause {
  const lower = phrase.toLowerCase();
  const clauses: Clause[] = [];
  const channelMatch = /\b(sms|email|whatsapp|push|voice)\b/.exec(lower);
  const channel = channelMatch ? (channelMatch[1].toUpperCase() as ChannelKind) : undefined;

  if (/\bopen(ed)?\b/.test(lower)) {
    const m = /(\d+)\s*day/.exec(lower);
    clauses.push({ activity: { kind: 'OPENED', channel, within: { days: m ? Number(m[1]) : 30 } } });
  }
  if (/\bclicked?\b/.test(lower)) {
    const m = /(\d+)\s*day/.exec(lower);
    clauses.push({ activity: { kind: 'CLICKED', channel, within: { days: m ? Number(m[1]) : 30 } } });
  }
  if (/\b(unsubscribe|opt[- ]out|opt out)\b/.test(lower) && channel) {
    clauses.push({ consent: { channel, granted: false } });
  }
  if (/\b(vip|premium)\b/.test(lower)) {
    clauses.push({ attribute: { name: 'tier', op: 'eq', value: 'VIP' } });
  }
  return clauses.length === 1 ? clauses[0] : { all: clauses };
}
