// AI agent skill marketplace.
//
// prompt-library = reusable text prompts; this = reusable *callable*
// tools. A skill is a tool definition (JSON-Schema input, optional
// output schema, backing kind) that an agent can be granted access to.
//
// Lifecycle:
//   1. Tenant authors a skill, kind ∈ {OPENAPI, MCP, RAG, TENANT_TOOL,
//      WEB_SEARCH}. Initially PRIVATE.
//   2. Tenant promotes to TENANT (visible to all their agents) or
//      submits as GLOBAL_PENDING for platform-team review.
//   3. Platform team flips GLOBAL_PENDING → GLOBAL on approval.
//   4. Per-agent install rows wire the skill to specific agents with
//      a per-install policy (rate limits, max-cost-per-run, allowed
//      arg patterns).
//
// Daily usage rollup drives the dashboard's per-skill success-rate +
// cost-per-call tiles. The actual runtime invocation lives in the AI
// plane; this service is the registry + policy + usage rollup.

import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type SkillKind =
  | 'BUILTIN'
  | 'OPENAPI'
  | 'MCP'
  | 'WEB_SEARCH'
  | 'RAG'
  | 'TENANT_TOOL';

export type Visibility = 'PRIVATE' | 'TENANT' | 'GLOBAL_PENDING' | 'GLOBAL';

export interface AgentSkill {
  id: string;
  tenantId: string | null;
  name: string;
  slug: string;
  description: string;
  kind: SkillKind;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown> | null;
  config: Record<string, unknown>;
  visibility: Visibility;
  version: string;
  avgCostMillicents: number;
  createdAt: string;
  updatedAt: string;
}

export interface SkillInstall {
  id: string;
  tenantId: string;
  agentId: string;
  skillId: string;
  policy: Record<string, unknown>;
  enabled: boolean;
  installedAt: string;
  installedBy: string | null;
}

@Injectable()
export class AgentSkillsService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Skill CRUD --------------------------------------------------

  async createSkill(input: {
    tenantId: string;
    name: string;
    slug: string;
    description: string;
    kind: SkillKind;
    inputSchema: Record<string, unknown>;
    outputSchema?: Record<string, unknown>;
    config?: Record<string, unknown>;
    version?: string;
    createdBy: string;
  }): Promise<AgentSkill> {
    if (!/^[a-z0-9_-]+$/.test(input.slug)) {
      throw new BadRequestException('slug must match [a-z0-9_-]+');
    }
    if (input.kind === 'BUILTIN') {
      throw new BadRequestException('BUILTIN skills can only be created by the platform team');
    }
    validateConfigForKind(input.kind, input.config ?? {});
    const id = crypto.randomUUID();
    try {
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO agent_skills
           (id, tenant_id, name, slug, description, kind, input_schema, output_schema,
            config, version, created_by)
         VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7::jsonb, $8::jsonb,
                 COALESCE($9::jsonb, '{}'::jsonb), COALESCE($10, '1.0.0'), $11::uuid)`,
        id,
        input.tenantId,
        input.name,
        input.slug,
        input.description,
        input.kind,
        JSON.stringify(input.inputSchema),
        input.outputSchema ? JSON.stringify(input.outputSchema) : null,
        JSON.stringify(input.config ?? {}),
        input.version,
        input.createdBy,
      );
    } catch (err) {
      if (/unique/i.test((err as Error).message ?? '')) {
        throw new ConflictException(`slug "${input.slug}" already exists for this tenant`);
      }
      throw err;
    }
    return (await this.getSkill({ id, tenantId: input.tenantId }))!;
  }

  async setVisibility(input: {
    tenantId: string;
    id: string;
    visibility: Visibility;
  }): Promise<void> {
    if (input.visibility === 'GLOBAL') {
      throw new BadRequestException('only the platform admin endpoint can flip to GLOBAL');
    }
    const result = await this.prisma.$executeRawUnsafe(
      `UPDATE agent_skills SET visibility = $3, updated_at = now()
       WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      input.id,
      input.tenantId,
      input.visibility,
    );
    if (result === 0) throw new NotFoundException('skill not found');
  }

  async approveGlobal(input: { id: string }): Promise<void> {
    // Platform-admin gated by the route. Flips GLOBAL_PENDING → GLOBAL
    // and clears tenant_id so it's a true catalog entry.
    const result = await this.prisma.$executeRawUnsafe(
      `UPDATE agent_skills
       SET visibility = 'GLOBAL', tenant_id = NULL, updated_at = now()
       WHERE id = $1::uuid AND visibility = 'GLOBAL_PENDING'`,
      input.id,
    );
    if (result === 0) throw new ConflictException('skill not pending global approval');
  }

  async listForTenant(input: {
    tenantId: string;
    includeGlobal?: boolean;
  }): Promise<AgentSkill[]> {
    const rows = input.includeGlobal
      ? await this.prisma.$queryRawUnsafe<RawSkill[]>(
          `SELECT * FROM agent_skills
           WHERE (tenant_id = $1::uuid OR visibility = 'GLOBAL')
           ORDER BY name`,
          input.tenantId,
        )
      : await this.prisma.$queryRawUnsafe<RawSkill[]>(
          `SELECT * FROM agent_skills
           WHERE tenant_id = $1::uuid
           ORDER BY name`,
          input.tenantId,
        );
    return rows.map(toSkill);
  }

  async listGlobalCatalog(): Promise<AgentSkill[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawSkill[]>(
      `SELECT * FROM agent_skills WHERE visibility = 'GLOBAL' ORDER BY name`,
    );
    return rows.map(toSkill);
  }

  async getSkill(input: { id: string; tenantId?: string }): Promise<AgentSkill | null> {
    const [row] = input.tenantId
      ? await this.prisma.$queryRawUnsafe<RawSkill[]>(
          `SELECT * FROM agent_skills
           WHERE id = $1::uuid AND (tenant_id = $2::uuid OR visibility = 'GLOBAL')`,
          input.id,
          input.tenantId,
        )
      : await this.prisma.$queryRawUnsafe<RawSkill[]>(
          `SELECT * FROM agent_skills
           WHERE id = $1::uuid`,
          input.id,
        );
    return row ? toSkill(row) : null;
  }

  // ---------- Install management -----------------------------------------

  async install(input: {
    tenantId: string;
    agentId: string;
    skillId: string;
    policy?: Record<string, unknown>;
    installedBy: string;
  }): Promise<SkillInstall> {
    const skill = await this.getSkill({ id: input.skillId, tenantId: input.tenantId });
    if (!skill) throw new NotFoundException('skill not found or not visible to this tenant');
    const id = crypto.randomUUID();
    try {
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO agent_skill_installs
           (id, tenant_id, agent_id, skill_id, policy, installed_by)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid,
                 COALESCE($5::jsonb, '{}'::jsonb), $6::uuid)`,
        id,
        input.tenantId,
        input.agentId,
        input.skillId,
        JSON.stringify(input.policy ?? {}),
        input.installedBy,
      );
    } catch (err) {
      if (/unique/i.test((err as Error).message ?? '')) {
        throw new ConflictException('skill already installed on this agent');
      }
      throw err;
    }
    return (await this.getInstall({ id, tenantId: input.tenantId }))!;
  }

  async setInstallEnabled(input: {
    tenantId: string;
    installId: string;
    enabled: boolean;
  }): Promise<void> {
    const result = await this.prisma.$executeRawUnsafe(
      `UPDATE agent_skill_installs SET enabled = $3
       WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      input.installId,
      input.tenantId,
      input.enabled,
    );
    if (result === 0) throw new NotFoundException('install not found');
  }

  async uninstall(input: { tenantId: string; installId: string }): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `DELETE FROM agent_skill_installs
       WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      input.installId,
      input.tenantId,
    );
  }

  async installsForAgent(input: { tenantId: string; agentId: string }): Promise<{
    install: SkillInstall;
    skill: AgentSkill;
  }[]> {
    type Row = RawInstall & {
      s_id: string;
      s_tenant_id: string | null;
      s_name: string;
      s_slug: string;
      s_description: string;
      s_kind: SkillKind;
      s_input_schema: Record<string, unknown>;
      s_output_schema: Record<string, unknown> | null;
      s_config: Record<string, unknown>;
      s_visibility: Visibility;
      s_version: string;
      s_avg_cost_millicents: bigint | number;
      s_created_at: Date;
      s_updated_at: Date;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT i.*,
              s.id AS s_id, s.tenant_id AS s_tenant_id, s.name AS s_name,
              s.slug AS s_slug, s.description AS s_description, s.kind AS s_kind,
              s.input_schema AS s_input_schema, s.output_schema AS s_output_schema,
              s.config AS s_config, s.visibility AS s_visibility, s.version AS s_version,
              s.avg_cost_millicents AS s_avg_cost_millicents,
              s.created_at AS s_created_at, s.updated_at AS s_updated_at
       FROM agent_skill_installs i
       JOIN agent_skills s ON i.skill_id = s.id
       WHERE i.tenant_id = $1::uuid AND i.agent_id = $2::uuid
       ORDER BY i.installed_at DESC`,
      input.tenantId,
      input.agentId,
    );
    return rows.map((r) => ({
      install: toInstall(r),
      skill: toSkill({
        id: r.s_id,
        tenant_id: r.s_tenant_id,
        name: r.s_name,
        slug: r.s_slug,
        description: r.s_description,
        kind: r.s_kind,
        input_schema: r.s_input_schema,
        output_schema: r.s_output_schema,
        config: r.s_config,
        visibility: r.s_visibility,
        version: r.s_version,
        avg_cost_millicents: r.s_avg_cost_millicents,
        created_at: r.s_created_at,
        updated_at: r.s_updated_at,
      }),
    }));
  }

  async getInstall(input: { id: string; tenantId: string }): Promise<SkillInstall | null> {
    const [row] = await this.prisma.$queryRawUnsafe<RawInstall[]>(
      `SELECT * FROM agent_skill_installs
       WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      input.id,
      input.tenantId,
    );
    return row ? toInstall(row) : null;
  }

  // ---------- Usage telemetry --------------------------------------------

  // AI plane calls this after each invocation. Buckets into the daily
  // rollup table; the controller renders trend charts directly off it.
  async recordInvocation(input: {
    installId: string;
    success: boolean;
    costMillicents: number;
    latencyMs?: number;
  }): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO agent_skill_usage_daily
         (install_id, day, invocations, errors, cost_millicents, avg_latency_ms)
       VALUES ($1::uuid, CURRENT_DATE, 1, $2, $3, $4)
       ON CONFLICT (install_id, day) DO UPDATE SET
         invocations = agent_skill_usage_daily.invocations + 1,
         errors = agent_skill_usage_daily.errors + EXCLUDED.errors,
         cost_millicents = agent_skill_usage_daily.cost_millicents + EXCLUDED.cost_millicents,
         avg_latency_ms = CASE
           WHEN EXCLUDED.avg_latency_ms IS NULL THEN agent_skill_usage_daily.avg_latency_ms
           ELSE ((agent_skill_usage_daily.avg_latency_ms * agent_skill_usage_daily.invocations) + EXCLUDED.avg_latency_ms) / (agent_skill_usage_daily.invocations + 1)
         END`,
      input.installId,
      input.success ? 0 : 1,
      input.costMillicents,
      input.latencyMs ?? null,
    );
  }

  async usageForInstall(input: { installId: string; days?: number }): Promise<{
    day: string;
    invocations: number;
    errors: number;
    costMillicents: number;
    avgLatencyMs: number | null;
  }[]> {
    const days = input.days ?? 30;
    type Row = {
      day: Date;
      invocations: number;
      errors: number;
      cost_millicents: bigint | number;
      avg_latency_ms: number | null;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT day, invocations, errors, cost_millicents, avg_latency_ms
       FROM agent_skill_usage_daily
       WHERE install_id = $1::uuid
         AND day >= (now() - ($2 || ' days')::interval)::date
       ORDER BY day ASC`,
      input.installId,
      String(days),
    );
    return rows.map((r) => ({
      day: r.day.toISOString().slice(0, 10),
      invocations: r.invocations,
      errors: r.errors,
      costMillicents: Number(r.cost_millicents),
      avgLatencyMs: r.avg_latency_ms,
    }));
  }
}

// ---------- Helpers --------------------------------------------------------

function validateConfigForKind(kind: SkillKind, config: Record<string, unknown>): void {
  switch (kind) {
    case 'OPENAPI':
      if (!config.specRef || !config.operationId) {
        throw new BadRequestException('OPENAPI skills require config.specRef + operationId');
      }
      break;
    case 'MCP':
      if (!config.serverUrl || !config.toolName) {
        throw new BadRequestException('MCP skills require config.serverUrl + toolName');
      }
      break;
    case 'RAG':
      if (!config.collectionId) {
        throw new BadRequestException('RAG skills require config.collectionId');
      }
      break;
    case 'WEB_SEARCH':
      if (!config.engine) {
        throw new BadRequestException('WEB_SEARCH skills require config.engine');
      }
      break;
    default:
      // BUILTIN + TENANT_TOOL: no required shape.
      break;
  }
}

interface RawSkill {
  id: string;
  tenant_id: string | null;
  name: string;
  slug: string;
  description: string;
  kind: SkillKind;
  input_schema: Record<string, unknown>;
  output_schema: Record<string, unknown> | null;
  config: Record<string, unknown>;
  visibility: Visibility;
  version: string;
  avg_cost_millicents: bigint | number;
  created_at: Date;
  updated_at: Date;
}

interface RawInstall {
  id: string;
  tenant_id: string;
  agent_id: string;
  skill_id: string;
  policy: Record<string, unknown>;
  enabled: boolean;
  installed_at: Date;
  installed_by: string | null;
}

function toSkill(r: RawSkill): AgentSkill {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    name: r.name,
    slug: r.slug,
    description: r.description,
    kind: r.kind,
    inputSchema: r.input_schema,
    outputSchema: r.output_schema,
    config: r.config,
    visibility: r.visibility,
    version: r.version,
    avgCostMillicents: Number(r.avg_cost_millicents),
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

function toInstall(r: RawInstall): SkillInstall {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    agentId: r.agent_id,
    skillId: r.skill_id,
    policy: r.policy,
    enabled: r.enabled,
    installedAt: r.installed_at.toISOString(),
    installedBy: r.installed_by,
  };
}
