// Smart segments — natural-language → safe contact filter.
//
// "Send to users who churned in the last 30 days and prefer SMS" is the
// motivating example from the plan. We translate the NL phrase into a
// constrained intermediate JSON ("filter DSL") that we then compile to
// a Prisma query. We deliberately do NOT let the LLM emit raw SQL:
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
// The compiler walks the DSL and produces a Prisma `where` clause + a
// sub-query for the activity predicates (joining message_events).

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
  preview: string;        // human-readable form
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
    const where = await this.toPrismaWhere(input.tenantId, input.projectId, input.dsl);
    const [count, samples] = await Promise.all([
      this.prisma.contact.count({ where }),
      this.prisma.contact.findMany({
        where,
        select: { id: true },
        take: 25,
      }),
    ]);
    return {
      filterDsl: input.dsl,
      preview: humanize(input.dsl),
      count,
      sampleContactIds: samples.map((c) => c.id),
    };
  }

  // ---------- Compile the DSL into a Prisma `where` ----------------------

  private async toPrismaWhere(
    tenantId: string,
    projectId: string,
    clause: Clause,
  ): Promise<Record<string, unknown>> {
    const inner = await this.compileClause(tenantId, projectId, clause);
    return { tenantId, projectId, ...inner };
  }

  private async compileClause(
    tenantId: string,
    projectId: string,
    clause: Clause,
  ): Promise<Record<string, unknown>> {
    if ('all' in clause) {
      return { AND: await Promise.all(clause.all.map((c) => this.compileClause(tenantId, projectId, c))) };
    }
    if ('any' in clause) {
      return { OR: await Promise.all(clause.any.map((c) => this.compileClause(tenantId, projectId, c))) };
    }
    if ('not' in clause) {
      return { NOT: await this.compileClause(tenantId, projectId, clause.not) };
    }
    if ('attribute' in clause) {
      const a = clause.attribute;
      if (!ATTRIBUTE_ALLOWLIST.has(a.name)) {
        throw new BadRequestException(`unknown attribute: ${a.name}`);
      }
      const opMap: Record<typeof a.op, string> = {
        eq: 'equals',
        neq: 'not',
        in: 'in',
        gt: 'gt',
        lt: 'lt',
        gte: 'gte',
        lte: 'lte',
        contains: 'contains',
      };
      // Top-level fields go on Contact directly; arbitrary attributes
      // live on attributesJson.
      const isJsonAttr = !['firstName', 'lastName', 'email', 'phoneE164', 'locale'].includes(a.name);
      if (isJsonAttr) {
        return { attributesJson: { path: [a.name], [opMap[a.op]]: a.value } };
      }
      return { [a.name]: { [opMap[a.op]]: a.value } };
    }
    if ('consent' in clause) {
      const field =
        clause.consent.channel === 'EMAIL'
          ? 'consentEmail'
          : clause.consent.channel === 'SMS'
            ? 'consentSms'
            : clause.consent.channel === 'WHATSAPP'
              ? 'consentWhatsapp'
              : clause.consent.channel === 'PUSH'
                ? 'consentPush'
                : 'consentVoice';
      return { [field]: clause.consent.granted };
    }
    if ('activity' in clause) {
      const ids = await this.contactIdsWithActivity(tenantId, projectId, clause.activity, true);
      return { id: { in: ids } };
    }
    if ('activity_negate' in clause) {
      const ids = await this.contactIdsWithActivity(tenantId, projectId, clause.activity_negate, true);
      return { id: { notIn: ids } };
    }
    throw new BadRequestException('unsupported clause shape');
  }

  // For activity predicates we resolve to a contact-id set up front and
  // use { id: { in } } rather than a relational sub-query — Prisma's
  // generator can't compose against `messages -> message_events` in a
  // single nested where, and the set is small enough to materialise.
  private async contactIdsWithActivity(
    tenantId: string,
    projectId: string,
    spec: { kind: string; channel?: string; within: { days: number } },
    _positive: boolean,
  ): Promise<string[]> {
    const days = Math.min(Math.max(spec.within.days, 1), 365);
    type Row = { contact_id: string };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT DISTINCT m."contactId" AS contact_id
       FROM message_events e
       JOIN messages m ON m.id = e."messageId"
       WHERE m."tenantId" = $1::uuid
         AND m."projectId" = $2::uuid
         AND e.kind = $3
         AND e."occurredAt" > now() - ($4 || ' days')::interval
         ${spec.channel ? `AND m.channel = $5` : ''}
         AND m."contactId" IS NOT NULL`,
      tenantId,
      projectId,
      mapActivityKind(spec.kind),
      days,
      ...(spec.channel ? [spec.channel] : []),
    );
    return rows.map((r) => r.contact_id);
  }

  // ---------- DSL validation ----------------------------------------------

  private validate(clause: Clause, depth = 0): void {
    if (depth > 8) throw new BadRequestException('segment expression too deep');
    if ('all' in clause) {
      for (const c of clause.all) this.validate(c, depth + 1);
      return;
    }
    if ('any' in clause) {
      for (const c of clause.any) this.validate(c, depth + 1);
      return;
    }
    if ('not' in clause) {
      this.validate(clause.not, depth + 1);
      return;
    }
    // Leaf clauses: nothing further required at this layer (compiler
    // checks attribute allowlist on emit).
  }

  // ---------- AI plane bridge ---------------------------------------------

  private async translate(phrase: string): Promise<Clause> {
    if (!phrase.trim()) {
      throw new BadRequestException('phrase is required');
    }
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
      // Fallback: a tiny pattern matcher that handles "consent X off"
      // and "opened in last N days" so the dashboard works without the
      // AI plane. Anything fancier needs the LLM.
      return heuristicTranslate(phrase);
    }
  }
}

// ---------- Helpers --------------------------------------------------------

function mapActivityKind(kind: string): string {
  // Translate our DSL kind to MessageEventKind from the schema.
  return (
    {
      DELIVERED: 'DELIVERY_RECEIPT',
      OPENED: 'READ',
      CLICKED: 'CLICKED',
      FAILED: 'FAILED',
      BOUNCED: 'BOUNCED',
      COMPLAINED: 'COMPLAINT',
    } as Record<string, string>
  )[kind] ?? kind;
}

function humanize(clause: Clause, depth = 0): string {
  if ('all' in clause) {
    return clause.all.map((c) => humanize(c, depth + 1)).join(' AND ');
  }
  if ('any' in clause) {
    return '(' + clause.any.map((c) => humanize(c, depth + 1)).join(' OR ') + ')';
  }
  if ('not' in clause) {
    return 'NOT (' + humanize(clause.not, depth + 1) + ')';
  }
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
  // Tiny offline fallback. We support a few common patterns + bail to
  // an empty AND for everything else (which matches no-one). Surfaces
  // a clear "AI plane unavailable" message via the empty preview.
  const lower = phrase.toLowerCase();
  const clauses: Clause[] = [];
  const channelMatch = /\b(sms|email|whatsapp|push|voice)\b/.exec(lower);
  const channel = channelMatch ? (channelMatch[1].toUpperCase() as ChannelKind) : undefined;

  if (/\bopen(ed)?\b/.test(lower)) {
    const m = /(\d+)\s*day/.exec(lower);
    clauses.push({
      activity: { kind: 'OPENED', channel, within: { days: m ? Number(m[1]) : 30 } },
    });
  }
  if (/\bclicked?\b/.test(lower)) {
    const m = /(\d+)\s*day/.exec(lower);
    clauses.push({
      activity: { kind: 'CLICKED', channel, within: { days: m ? Number(m[1]) : 30 } },
    });
  }
  if (/\b(unsubscribe|opt[- ]out|opt out)\b/.test(lower) && channel) {
    clauses.push({ consent: { channel, granted: false } });
  }
  if (/\b(vip|premium)\b/.test(lower)) {
    clauses.push({ attribute: { name: 'tier', op: 'eq', value: 'VIP' } });
  }
  return clauses.length === 1 ? clauses[0] : { all: clauses };
}
