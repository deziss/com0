// AgentService bridges the control plane (where auth + tenant data live) and
// the AI plane (where LangGraph + Pydantic AI run). Per request we:
//
//   1. Verify the agent belongs to the project and is enabled.
//   2. Enforce per-tenant quota (using last 24h AgentRun count as the budget
//      gate; production reads the active Plan's `aiAgentRuns` quota and
//      compares against UsageRecord rollups).
//   3. POST to the AI plane with a propagated traceparent so the run's
//      Langfuse trace stitches into the same end-to-end span tree.
//   4. Persist a thin AgentRun row immediately so the dashboard sees the run
//      "starting" state even before the AI plane reports back. The AI plane
//      is responsible for filling in tokens, cost, status, and the final
//      output via a Kafka event the control plane consumes.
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

const RUN_RATE_WINDOW_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class AgentService {
  private readonly log = new Logger(AgentService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly cfg: ConfigService,
  ) {}

  async invoke(input: InvokeAgentInput): Promise<AgentRunHandle> {
    const agent = await this.prisma.aIAgent.findFirst({
      where: { id: input.agentId, tenantId: input.tenantId, projectId: input.projectId },
    });
    if (!agent) throw new NotFoundException('agent not found');
    if (!agent.enabled) throw new ForbiddenException('agent disabled');

    await this.checkQuota(input.tenantId);

    const run = await this.prisma.agentRun.create({
      data: {
        tenantId: input.tenantId,
        projectId: input.projectId,
        agentId: input.agentId,
        agentVersionId: agent.activeVersionId,
        conversationId: input.conversationId,
        triggerSource: input.triggerSource ?? 'api',
        triggerJson: input.input as any,
        status: 'RUNNING',
      },
    });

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
          await this.prisma.agentRun.update({
            where: { id: run.id },
            data: { status: 'FAILED', errorMessage: `ai-plane ${res.status}: ${body.slice(0, 280)}` },
          });
          span.setStatus({ code: 2, message: `ai-plane ${res.status}` });
          throw new InternalServerErrorException(`AI plane returned ${res.status}`);
        }
      } finally {
        span.end();
      }
    } catch (err) {
      // Network-level errors aren't InternalServerExceptions yet — wrap.
      if (err instanceof InternalServerErrorException) throw err;
      this.log.warn(`AI plane unreachable: ${(err as Error).message}`);
      await this.prisma.agentRun.update({
        where: { id: run.id },
        data: { status: 'FAILED', errorMessage: (err as Error).message },
      });
      throw new InternalServerErrorException('AI plane unreachable');
    }

    return {
      runId: run.id,
      agentId: agent.id,
      status: run.status as AgentRunHandle['status'],
      startedAt: run.startedAt,
    };
  }

  async getRun(tenantId: string, runId: string) {
    const run = await this.prisma.agentRun.findFirst({
      where: { id: runId, tenantId },
      include: { steps: { orderBy: { index: 'asc' } } },
    });
    if (!run) throw new NotFoundException('run not found');
    return run;
  }

  /**
   * Quota gate. Counts agent runs in the last 24h for the tenant; rejects
   * once the active subscription's `aiAgentRunsPerDay` is exhausted.
   *
   * The plan field is intentionally read from `featuresJson` (a JSON column)
   * rather than a typed column because plan shapes evolve faster than
   * migrations during early product iteration.
   */
  private async checkQuota(tenantId: string) {
    const sub = await this.prisma.subscription.findFirst({
      where: { tenantId, status: { in: ['TRIALING', 'ACTIVE'] } },
      include: { plan: true },
    });
    if (!sub) {
      throw new BadRequestException('no active subscription — cannot run agents');
    }
    const features = (sub.plan.featuresJson ?? {}) as Record<string, unknown>;
    const cap = Number(features.aiAgentRunsPerDay ?? Infinity);
    if (!Number.isFinite(cap)) return;

    const since = new Date(Date.now() - RUN_RATE_WINDOW_MS);
    const used = await this.prisma.agentRun.count({
      where: { tenantId, startedAt: { gte: since } },
    });
    if (used >= cap) {
      throw new ForbiddenException(
        `tenant has used ${used}/${cap} agent runs in the last 24h — upgrade plan to continue`,
      );
    }
  }
}
