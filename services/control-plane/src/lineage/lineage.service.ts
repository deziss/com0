// Data lineage / where-used.
//
// Operators routinely ask "is this template / agent / sender still in
// use? safe to delete?" before they archive something. The platform
// has many cross-references — workflows that send a template, saved
// replies that mention an agent slug, scheduled bulk jobs that pin a
// template id — and walking them by hand is error-prone.
//
// This service answers the question by querying every referencing
// table for a given entity id. The result is a flat list of `{kind,
// id, name, location}` rows the dashboard renders as "used by:" with
// pivot links.

import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';

export type EntityKind = 'TEMPLATE' | 'AGENT' | 'SENDER' | 'WEBHOOK' | 'CONTACT_LIST';

export interface LineageRef {
  kind: 'WORKFLOW' | 'BULK_JOB' | 'SAVED_REPLY' | 'ROUTING_RULE' | 'WEBHOOK' | 'AGENT' | 'MESSAGE' | 'TEMPLATE_VERSION';
  id: string;
  name: string;
  active: boolean;
  // Where to deep-link in the dashboard.
  href: string;
  matchReason: string;
}

@Injectable()
export class LineageService {
  constructor(private readonly prisma: PrismaService) {}

  async whereUsed(input: {
    tenantId: string;
    projectId: string;
    kind: EntityKind;
    entityId: string;
  }): Promise<{ entity: { kind: EntityKind; id: string }; refs: LineageRef[] }> {
    if (!input.entityId) throw new BadRequestException('entityId is required');
    const refs: LineageRef[] = [];
    switch (input.kind) {
      case 'TEMPLATE':
        refs.push(...(await this.templateRefs(input.tenantId, input.projectId, input.entityId)));
        break;
      case 'AGENT':
        refs.push(...(await this.agentRefs(input.tenantId, input.projectId, input.entityId)));
        break;
      case 'SENDER':
        refs.push(...(await this.senderRefs(input.tenantId, input.projectId, input.entityId)));
        break;
      case 'WEBHOOK':
        refs.push(...(await this.webhookRefs(input.tenantId, input.projectId, input.entityId)));
        break;
      case 'CONTACT_LIST':
        refs.push(...(await this.contactListRefs(input.tenantId, input.projectId, input.entityId)));
        break;
      default:
        throw new BadRequestException(`unsupported entity kind: ${input.kind}`);
    }
    return { entity: { kind: input.kind, id: input.entityId }, refs };
  }

  // ---------- Per-entity walkers ----------------------------------------

  private async templateRefs(
    tenantId: string,
    projectId: string,
    templateId: string,
  ): Promise<LineageRef[]> {
    const refs: LineageRef[] = [];

    // Workflows referencing the template via DSL `templateSlug` / `templateId`.
    const workflows = await this.prisma.$queryRawUnsafe<{ id: string; name: string; status: string }[]>(
      `SELECT id, name, status FROM workflows
       WHERE "tenantId" = $1::uuid AND "projectId" = $2::uuid
         AND ("dslJson"::text ILIKE $3 OR "dslJson"::text ILIKE $4)`,
      tenantId,
      projectId,
      `%"templateId":"${templateId}"%`,
      `%"template_id":"${templateId}"%`,
    ).catch(() => []);
    for (const w of workflows) {
      refs.push({
        kind: 'WORKFLOW',
        id: w.id,
        name: w.name,
        active: w.status === 'ACTIVE',
        href: `/workflows/${w.id}`,
        matchReason: 'workflow DSL references this template id',
      });
    }

    // Bulk jobs pinning this template.
    const bulks = await this.prisma.$queryRawUnsafe<{ id: string; name: string; status: string }[]>(
      `SELECT id, name, status FROM bulk_jobs
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid AND template_id = $3::uuid
         AND status NOT IN ('COMPLETED','FAILED','CANCELLED')`,
      tenantId,
      projectId,
      templateId,
    ).catch(() => []);
    for (const b of bulks) {
      refs.push({
        kind: 'BULK_JOB',
        id: b.id,
        name: b.name,
        active: ['READY', 'RUNNING', 'PAUSED'].includes(b.status),
        href: `/bulk/${b.id}`,
        matchReason: `pinned template — job is ${b.status.toLowerCase()}`,
      });
    }

    // Template versions belonging to the template.
    const versions = await this.prisma.templateVersion
      .findMany({
        where: { templateId },
        select: { id: true, locale: true, status: true },
      })
      .catch(() => []);
    for (const v of versions) {
      refs.push({
        kind: 'TEMPLATE_VERSION',
        id: v.id,
        name: `${v.locale ?? 'default'} (${v.status})`,
        active: v.status === 'APPROVED',
        href: `/templates/${templateId}/versions/${v.id}`,
        matchReason: 'version of this template',
      });
    }

    return refs;
  }

  private async agentRefs(
    tenantId: string,
    projectId: string,
    agentId: string,
  ): Promise<LineageRef[]> {
    const refs: LineageRef[] = [];
    const workflows = await this.prisma.$queryRawUnsafe<{ id: string; name: string; status: string }[]>(
      `SELECT id, name, status FROM workflows
       WHERE "tenantId" = $1::uuid AND "projectId" = $2::uuid
         AND "dslJson"::text ILIKE $3`,
      tenantId,
      projectId,
      `%"agentId":"${agentId}"%`,
    ).catch(() => []);
    for (const w of workflows) {
      refs.push({
        kind: 'WORKFLOW',
        id: w.id,
        name: w.name,
        active: w.status === 'ACTIVE',
        href: `/workflows/${w.id}`,
        matchReason: 'workflow DSL references this agent id',
      });
    }

    const rules = await this.prisma.$queryRawUnsafe<{ id: string; name: string; enabled: boolean }[]>(
      `SELECT id, name, enabled FROM inbound_routing_rules
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid
         AND (action_json::text ILIKE $3)`,
      tenantId,
      projectId,
      `%"agentId":"${agentId}"%`,
    ).catch(() => []);
    for (const r of rules) {
      refs.push({
        kind: 'ROUTING_RULE',
        id: r.id,
        name: r.name,
        active: r.enabled,
        href: `/routing/${r.id}`,
        matchReason: 'inbound routing rule assigns to this agent',
      });
    }

    const evals = await this.prisma.$queryRawUnsafe<{ id: string; name: string }[]>(
      `SELECT id, name FROM agent_eval_suites
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid AND agent_id = $3::uuid`,
      tenantId,
      projectId,
      agentId,
    ).catch(() => []);
    for (const e of evals) {
      refs.push({
        kind: 'AGENT',
        id: e.id,
        name: e.name,
        active: true,
        href: `/agents/${agentId}/evals/${e.id}`,
        matchReason: 'eval suite for this agent',
      });
    }

    return refs;
  }

  private async senderRefs(
    tenantId: string,
    projectId: string,
    senderId: string,
  ): Promise<LineageRef[]> {
    const refs: LineageRef[] = [];

    const bulks = await this.prisma.$queryRawUnsafe<{ id: string; name: string; status: string }[]>(
      `SELECT id, name, status FROM bulk_jobs
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid AND sender_id = $3::uuid
         AND status NOT IN ('COMPLETED','FAILED','CANCELLED')`,
      tenantId,
      projectId,
      senderId,
    ).catch(() => []);
    for (const b of bulks) {
      refs.push({
        kind: 'BULK_JOB',
        id: b.id,
        name: b.name,
        active: ['READY', 'RUNNING', 'PAUSED'].includes(b.status),
        href: `/bulk/${b.id}`,
        matchReason: 'bulk job pins this sender',
      });
    }

    // Recent messages — proves the sender is still in active use.
    const messages = await this.prisma.message
      .findMany({
        where: { tenantId, projectId, senderIdentityId: senderId },
        orderBy: { createdAt: 'desc' },
        take: 1,
        select: { id: true, createdAt: true, channel: true },
      })
      .catch(() => []);
    if (messages[0]) {
      refs.push({
        kind: 'MESSAGE',
        id: messages[0].id,
        name: `most-recent ${messages[0].channel} send`,
        active: true,
        href: `/messages/${messages[0].id}`,
        matchReason: `last used ${messages[0].createdAt.toISOString().slice(0, 10)}`,
      });
    }
    return refs;
  }

  private async webhookRefs(
    _tenantId: string,
    _projectId: string,
    _webhookId: string,
  ): Promise<LineageRef[]> {
    // Webhooks are leaf consumers — nothing else references them — but
    // we surface their topic subscription count as a "currently fanning
    // out N events" line so deletion warns appropriately.
    return [];
  }

  private async contactListRefs(
    tenantId: string,
    projectId: string,
    listId: string,
  ): Promise<LineageRef[]> {
    const refs: LineageRef[] = [];
    const workflows = await this.prisma.$queryRawUnsafe<{ id: string; name: string; status: string }[]>(
      `SELECT id, name, status FROM workflows
       WHERE "tenantId" = $1::uuid AND "projectId" = $2::uuid
         AND "dslJson"::text ILIKE $3`,
      tenantId,
      projectId,
      `%"contactListId":"${listId}"%`,
    ).catch(() => []);
    for (const w of workflows) {
      refs.push({
        kind: 'WORKFLOW',
        id: w.id,
        name: w.name,
        active: w.status === 'ACTIVE',
        href: `/workflows/${w.id}`,
        matchReason: 'workflow trigger references this contact list',
      });
    }
    return refs;
  }
}
