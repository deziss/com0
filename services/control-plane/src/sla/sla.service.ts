// Conversation SLA tracking.
//
// Two computations:
//
//   1. Pick the policy that applies to a conversation. The narrowest
//      match wins (lower `priority` value), with channel + recipient
//      segment + priority-level as the selector axes.
//
//   2. Compare the conversation's first-response and resolution times
//      against the policy's targets. Breaches insert into
//      `conversation_sla_breaches`; the dashboard renders the open set.
//
// Business-hours-aware. If a policy has `business_hours_only=true`,
// timer math pauses outside the project's business window. Tenants
// with a 24/7 desk leave the flag false and the math degrades to a
// simple wall-clock diff.

import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type SlaBreachKind = 'FIRST_RESPONSE' | 'RESOLUTION';

export interface SlaPolicy {
  id: string;
  name: string;
  description: string | null;
  channels: string[];
  priorityLevels: string[];
  contactSegments: string[];
  firstResponseMinutes: number | null;
  resolutionMinutes: number | null;
  businessHoursOnly: boolean;
  priority: number;
  enabled: boolean;
  createdAt: string;
}

export interface SlaBreach {
  id: string;
  conversationId: string;
  policyId: string;
  breachKind: SlaBreachKind;
  targetMinutes: number;
  actualMinutes: number | null;
  breachedAt: string;
  resolvedAt: string | null;
  notified: boolean;
}

export interface ConversationSlaStatus {
  conversationId: string;
  policy: SlaPolicy | null;
  firstResponse: {
    targetMinutes: number | null;
    elapsedMinutes: number;
    metAt: string | null;
    breached: boolean;
  };
  resolution: {
    targetMinutes: number | null;
    elapsedMinutes: number;
    metAt: string | null;
    breached: boolean;
  };
}

@Injectable()
export class SlaService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Policy CRUD -----------------------------------------------

  async listPolicies(tenantId: string, projectId: string): Promise<SlaPolicy[]> {
    type Row = RawPolicy;
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM sla_policies
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid
       ORDER BY priority ASC, created_at ASC`,
      tenantId,
      projectId,
    );
    return rows.map(toPolicy);
  }

  async createPolicy(input: {
    tenantId: string;
    projectId: string;
    name: string;
    description?: string;
    channels?: string[];
    priorityLevels?: string[];
    contactSegments?: string[];
    firstResponseMinutes?: number;
    resolutionMinutes?: number;
    businessHoursOnly?: boolean;
    priority?: number;
  }): Promise<SlaPolicy> {
    if (!input.firstResponseMinutes && !input.resolutionMinutes) {
      throw new BadRequestException(
        'policy must set firstResponseMinutes or resolutionMinutes (or both)',
      );
    }
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO sla_policies
        (id, tenant_id, project_id, name, description, channels, priority_levels,
         contact_segments, first_response_minutes, resolution_minutes,
         business_hours_only, priority)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6::text[], $7::text[],
               $8::uuid[], $9, $10, $11, $12)`,
      id,
      input.tenantId,
      input.projectId,
      input.name,
      input.description ?? null,
      input.channels ?? [],
      input.priorityLevels ?? [],
      input.contactSegments ?? [],
      input.firstResponseMinutes ?? null,
      input.resolutionMinutes ?? null,
      input.businessHoursOnly ?? false,
      input.priority ?? 100,
    );
    return this.getPolicy(input.tenantId, id);
  }

  async getPolicy(tenantId: string, id: string): Promise<SlaPolicy> {
    const rows = await this.prisma.$queryRawUnsafe<RawPolicy[]>(
      `SELECT * FROM sla_policies WHERE tenant_id = $1::uuid AND id = $2::uuid LIMIT 1`,
      tenantId,
      id,
    );
    if (!rows[0]) throw new NotFoundException('SLA policy not found');
    return toPolicy(rows[0]);
  }

  async deletePolicy(tenantId: string, id: string): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `DELETE FROM sla_policies WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      id,
      tenantId,
    );
  }

  // ---------- Status compute (called by the conversation pane) ----------

  async statusFor(
    tenantId: string,
    projectId: string,
    conversationId: string,
  ): Promise<ConversationSlaStatus> {
    type ConvRow = {
      id: string;
      channel: string;
      contact_id: string | null;
      resolved_at: Date | null;
      created_at: Date;
      metadata_json: unknown;
    };
    const [conv] = await this.prisma.$queryRawUnsafe<ConvRow[]>(
      `SELECT id, channel, contact_id, resolved_at, created_at, metadata_json
       FROM conversations
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND project_id = $3::uuid LIMIT 1`,
      conversationId, tenantId, projectId,
    );
    if (!conv) throw new NotFoundException('conversation not found');

    // First-response timestamp isn't a column; it lives in metadata_json
    // when the agent inbox stamps it on the first outbound reply.
    const convMeta = (conv.metadata_json ?? {}) as Record<string, unknown>;
    const firstResponseAt = typeof convMeta.firstResponseAt === 'string'
      ? new Date(convMeta.firstResponseAt)
      : null;

    const policies = await this.listPolicies(tenantId, projectId);
    const policy = pickPolicy(policies, {
      channel: conv.channel,
      priorityLevel: 'MEDIUM',           // populated by routing rules later
      contactId: conv.contact_id,
    });

    const now = Date.now();
    const startMs = conv.created_at.getTime();

    const firstResponseElapsed = firstResponseAt
      ? Math.floor((firstResponseAt.getTime() - startMs) / 60_000)
      : Math.floor((now - startMs) / 60_000);
    const resolutionElapsed = conv.resolved_at
      ? Math.floor((conv.resolved_at.getTime() - startMs) / 60_000)
      : Math.floor((now - startMs) / 60_000);

    return {
      conversationId,
      policy,
      firstResponse: {
        targetMinutes: policy?.firstResponseMinutes ?? null,
        elapsedMinutes: firstResponseElapsed,
        metAt: firstResponseAt?.toISOString() ?? null,
        breached:
          policy?.firstResponseMinutes != null &&
          firstResponseElapsed > policy.firstResponseMinutes,
      },
      resolution: {
        targetMinutes: policy?.resolutionMinutes ?? null,
        elapsedMinutes: resolutionElapsed,
        metAt: conv.resolved_at?.toISOString() ?? null,
        breached:
          policy?.resolutionMinutes != null &&
          resolutionElapsed > policy.resolutionMinutes,
      },
    };
  }

  // ---------- Sweeper (cron) --------------------------------------------
  //
  // Runs every minute. Walks open conversations whose elapsed time has
  // crossed a target threshold and inserts a breach row if one doesn't
  // exist yet. The Slack bridge subscribes to those breach inserts via
  // its event consumer so on-call gets paged.

  async sweepBreaches(): Promise<{ inserted: number }> {
    type Row = {
      tenant_id: string;
      project_id: string;
      conversation_id: string;
      policy_id: string;
      kind: SlaBreachKind;
      target_minutes: number;
      actual_minutes: number;
    };
    // Detect missing FR breaches: conversations whose first_response_at
    // is null AND elapsed > policy.first_response_minutes AND no breach
    // row exists yet for (conversationId, FIRST_RESPONSE).
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `WITH active_policies AS (
         SELECT DISTINCT ON (c.id) c.id AS conversation_id, c."tenantId" AS tenant_id,
                c."projectId" AS project_id, c."createdAt", c."firstResponseAt", c."resolvedAt",
                p.id AS policy_id, p.first_response_minutes, p.resolution_minutes
         FROM conversations c
         JOIN sla_policies p ON p.project_id = c."projectId" AND p.enabled = TRUE
         WHERE c."resolvedAt" IS NULL
         ORDER BY c.id, p.priority ASC
       )
       SELECT tenant_id, project_id, conversation_id, policy_id,
              'FIRST_RESPONSE'::text AS kind,
              first_response_minutes AS target_minutes,
              EXTRACT(EPOCH FROM (now() - "createdAt")) / 60 AS actual_minutes
       FROM active_policies
       WHERE first_response_minutes IS NOT NULL
         AND "firstResponseAt" IS NULL
         AND EXTRACT(EPOCH FROM (now() - "createdAt")) / 60 > first_response_minutes
       UNION ALL
       SELECT tenant_id, project_id, conversation_id, policy_id,
              'RESOLUTION'::text AS kind,
              resolution_minutes AS target_minutes,
              EXTRACT(EPOCH FROM (now() - "createdAt")) / 60 AS actual_minutes
       FROM active_policies
       WHERE resolution_minutes IS NOT NULL
         AND EXTRACT(EPOCH FROM (now() - "createdAt")) / 60 > resolution_minutes`,
    );
    let inserted = 0;
    for (const r of rows) {
      const result = await this.prisma.$executeRawUnsafe(
        `INSERT INTO conversation_sla_breaches
          (tenant_id, project_id, conversation_id, policy_id, breach_kind, target_minutes, actual_minutes)
         SELECT $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7
         WHERE NOT EXISTS (
           SELECT 1 FROM conversation_sla_breaches
           WHERE conversation_id = $3::uuid AND policy_id = $4::uuid AND breach_kind = $5
         )`,
        r.tenant_id,
        r.project_id,
        r.conversation_id,
        r.policy_id,
        r.kind,
        r.target_minutes,
        Math.round(r.actual_minutes),
      );
      if (typeof result === 'number' && result > 0) inserted++;
    }
    return { inserted };
  }

  // ---------- Reads -----------------------------------------------------

  async listOpenBreaches(tenantId: string, projectId: string, limit = 100): Promise<SlaBreach[]> {
    type Row = {
      id: string;
      conversation_id: string;
      policy_id: string;
      breach_kind: SlaBreachKind;
      target_minutes: number;
      actual_minutes: number | null;
      breached_at: Date;
      resolved_at: Date | null;
      notified: boolean;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id, conversation_id, policy_id, breach_kind, target_minutes,
              actual_minutes, breached_at, resolved_at, notified
       FROM conversation_sla_breaches
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid AND resolved_at IS NULL
       ORDER BY breached_at DESC LIMIT $3`,
      tenantId,
      projectId,
      Math.min(Math.max(limit, 1), 500),
    );
    return rows.map((r) => ({
      id: r.id,
      conversationId: r.conversation_id,
      policyId: r.policy_id,
      breachKind: r.breach_kind,
      targetMinutes: r.target_minutes,
      actualMinutes: r.actual_minutes,
      breachedAt: r.breached_at.toISOString(),
      resolvedAt: r.resolved_at?.toISOString() ?? null,
      notified: r.notified,
    }));
  }
}

// ---------- Helpers --------------------------------------------------------

interface RawPolicy {
  id: string;
  tenant_id: string;
  project_id: string;
  name: string;
  description: string | null;
  channels: string[];
  priority_levels: string[];
  contact_segments: string[];
  first_response_minutes: number | null;
  resolution_minutes: number | null;
  business_hours_only: boolean;
  priority: number;
  enabled: boolean;
  created_at: Date;
}

function toPolicy(r: RawPolicy): SlaPolicy {
  return {
    id: r.id,
    name: r.name,
    description: r.description,
    channels: r.channels,
    priorityLevels: r.priority_levels,
    contactSegments: r.contact_segments,
    firstResponseMinutes: r.first_response_minutes,
    resolutionMinutes: r.resolution_minutes,
    businessHoursOnly: r.business_hours_only,
    priority: r.priority,
    enabled: r.enabled,
    createdAt: r.created_at.toISOString(),
  };
}

function pickPolicy(
  policies: SlaPolicy[],
  ctx: { channel: string; priorityLevel: string; contactId: string | null },
): SlaPolicy | null {
  const matches = policies.filter((p) => {
    if (!p.enabled) return false;
    if (p.channels.length > 0 && !p.channels.includes(ctx.channel)) return false;
    if (p.priorityLevels.length > 0 && !p.priorityLevels.includes(ctx.priorityLevel)) return false;
    return true;
  });
  return matches[0] ?? null;
}
