// AgentService bridges the control plane (where auth + tenant data live) and
// the AI plane (where LangGraph + Pydantic AI run). Per request we:
//
//   1. Verify the agent belongs to the project and is enabled.
//   2. Enforce per-tenant quota (last-24h run count vs. plan cap).
//   3. POST to the AI plane with a propagated traceparent so the Langfuse
//      trace stitches into the same end-to-end span.
//   4. Persist a thin AgentRun row immediately so the dashboard sees "RUNNING"
//      before the AI plane reports back. The AI plane fills in tokens, cost,
//      and final status via Kafka → control-plane consumer.
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { trace, propagation, context } from '@opentelemetry/api';
import { PrismaService } from '../common/prisma.service.js';

export interface InvokeAgentInput {
  tenantId: string;
  projectId: string;
  agentId: string;
  conversationId?: string;
  input: Record<string, unknown>;
  triggerSource?: string;
}

export interface AgentRunHandle {
  runId: string;
  agentId: string;
  status: 'RUNNING' | 'AWAITING_HUMAN' | 'COMPLETED' | 'FAILED';
  startedAt: Date;
}

interface AgentRow {
  id: string;
  enabled: boolean;
  active_version_id: string | null;
}

interface AgentRunRow {
  id: string;
  status: string;
  started_at: Date;
}

const RUN_RATE_WINDOW_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class AgentService {
  private readonly log = new Logger(AgentService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly cfg: ConfigService,
  ) {}

  async invoke(input: InvokeAgentInput): Promise<AgentRunHandle> {
    const [agent] = await this.prisma.$queryRawUnsafe<AgentRow[]>(
      `SELECT id, enabled, active_version_id
       FROM ai_agents
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND project_id = $3::uuid AND deleted_at IS NULL`,
      input.agentId,
      input.tenantId,
      input.projectId,
    );
    if (!agent) throw new NotFoundException('agent not found');
    if (!agent.enabled) throw new ForbiddenException('agent disabled');

    await this.checkQuota(input.tenantId);

    const [run] = await this.prisma.$queryRawUnsafe<AgentRunRow[]>(
      `INSERT INTO agent_runs
         (tenant_id, project_id, agent_id, agent_version_id,
          conversation_id, trigger_source, trigger_json)
       VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6,$7::jsonb)
       RETURNING id, status, started_at`,
      input.tenantId,
      input.projectId,
      input.agentId,
      agent.active_version_id,
      input.conversationId ?? null,
      input.triggerSource ?? 'api',
      JSON.stringify(input.input),
    );

    const aiURL = this.cfg.get<string>('AI_PLANE_URL') ?? 'http://localhost:5000';
    const url = `${aiURL.replace(/\/$/, '')}/v1/agents/invoke`;

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Com0-Tenant': input.tenantId,
      'X-Com0-Project': input.projectId,
      'X-Com0-Agent-Run': run.id,
    };
    propagation.inject(context.active(), headers, {
      set: (carrier, key, value) => {
        carrier[key] = String(value);
      },
    });

    try {
      const tracer = trace.getTracer('com0-control-plane');
      const span = tracer.startSpan('agent.invoke', {
        attributes: {
          'com0.tenant_id': input.tenantId,
          'com0.project_id': input.projectId,
          'com0.agent_id': input.agentId,
          'com0.run_id': run.id,
        },
      });
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            agent_id: input.agentId,
            tenant_id: input.tenantId,
            project_id: input.projectId,
            conversation_id: input.conversationId ?? null,
            input: input.input,
            trigger_source: input.triggerSource ?? 'api',
          }),
        });
        if (!res.ok) {
          const body = await res.text().catch(() => '');
          await this.prisma.$executeRawUnsafe(
            `UPDATE agent_runs SET status = 'FAILED', error_message = $2 WHERE id = $1::uuid`,
            run.id,
            `ai-plane ${res.status}: ${body.slice(0, 280)}`,
          );
          span.setStatus({ code: 2, message: `ai-plane ${res.status}` });
          throw new InternalServerErrorException(`AI plane returned ${res.status}`);
        }
      } finally {
        span.end();
      }
    } catch (err) {
      if (err instanceof InternalServerErrorException) throw err;
      this.log.warn(`AI plane unreachable: ${(err as Error).message}`);
      await this.prisma.$executeRawUnsafe(
        `UPDATE agent_runs SET status = 'FAILED', error_message = $2 WHERE id = $1::uuid`,
        run.id,
        (err as Error).message,
      );
      throw new InternalServerErrorException('AI plane unreachable');
    }

    return {
      runId: run.id,
      agentId: agent.id,
      status: run.status as AgentRunHandle['status'],
      startedAt: run.started_at,
    };
  }

  async getRun(tenantId: string, runId: string) {
    const [run] = await this.prisma.$queryRawUnsafe<Array<{
      id: string;
      tenant_id: string;
      project_id: string;
      agent_id: string;
      status: string;
      error_message: string | null;
      started_at: Date;
      completed_at: Date | null;
      tokens_used: number | null;
      cost_usd: string | null;
    }>>(
      `SELECT id, tenant_id, project_id, agent_id, status, error_message,
              started_at, finished_at AS completed_at,
              (tokens_input + tokens_output) AS tokens_used,
              (cost_micros_usd::numeric / 1000000.0) AS cost_usd
       FROM agent_runs
       WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      runId,
      tenantId,
    );
    if (!run) throw new NotFoundException('run not found');

    const steps = await this.prisma.$queryRawUnsafe<Array<{
      id: string;
      index: number;
      kind: string;
      input_json: unknown;
      output_json: unknown;
      started_at: Date;
      completed_at: Date | null;
    }>>(
      `SELECT id, index, kind, input_json, output_json, started_at, completed_at
       FROM agent_run_steps
       WHERE run_id = $1::uuid
       ORDER BY index ASC`,
      runId,
    );

    return { ...run, steps };
  }

  private async checkQuota(tenantId: string) {
    const [sub] = await this.prisma.$queryRawUnsafe<Array<{ features_json: unknown }>>(
      `SELECT p.features_json
       FROM subscriptions s
       JOIN plans p ON p.id = s.plan_id
       WHERE s.tenant_id = $1::uuid AND s.status IN ('TRIALING','ACTIVE')
       ORDER BY s.created_at DESC
       LIMIT 1`,
      tenantId,
    );
    if (!sub) throw new BadRequestException('no active subscription — cannot run agents');

    const features = (sub.features_json ?? {}) as Record<string, unknown>;
    const cap = Number(features.aiAgentRunsPerDay ?? Infinity);
    if (!Number.isFinite(cap)) return;

    const since = new Date(Date.now() - RUN_RATE_WINDOW_MS);
    const [{ count }] = await this.prisma.$queryRawUnsafe<[{ count: string }]>(
      `SELECT COUNT(*) AS count FROM agent_runs
       WHERE tenant_id = $1::uuid AND started_at >= $2`,
      tenantId,
      since,
    );
    const used = Number(count);
    if (used >= cap) {
      throw new ForbiddenException(
        `tenant has used ${used}/${cap} agent runs in the last 24h — upgrade plan to continue`,
      );
    }
  }
}
