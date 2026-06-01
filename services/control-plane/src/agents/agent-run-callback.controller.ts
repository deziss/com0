// AI-plane → control-plane callback surface.
//
// The Python AI plane runs agents end-to-end (LangGraph, tool calls,
// RAG, LLM invocations) and reports back here. Each callback is a thin
// HTTP POST authenticated by a shared bearer token (AI_CALLBACK_TOKEN)
// — the AI plane is internal, doesn't carry a user JWT, and runs at a
// different trust boundary than the dashboard.
//
// This controller fans out callbacks to the four producer services
// that were previously dormant:
//
//   • agent-cost-attribution — per-tool-call cost ledger (millicents).
//   • deflection-metrics      — terminal conversation outcomes.
//   • agent-evals             — eval-run case results + finalize.
//   • agent-skills            — per-install invocation telemetry.
//
// We also reconcile agent_runs state (RUNNING → COMPLETED / FAILED /
// AWAITING_HUMAN) at the end of each run so the dashboard reflects truth
// before the Kafka consumer catches up. Kafka is still the durable
// path; this is the synchronous "happy path" so a single missing event
// doesn't strand a run in RUNNING forever.

import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  HttpCode,
  Param,
  Post,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Min,
} from 'class-validator';
import { PrismaService } from '../common/prisma.service.js';
import {
  AgentCostAttributionService,
  type ToolKind,
  type ToolOutcome,
} from '../agent-cost-attribution/agent-cost-attribution.service.js';
import {
  DeflectionMetricsService,
  type DeflectionOutcome,
  type HandoffReason,
} from '../deflection-metrics/deflection-metrics.service.js';
import { AgentEvalsService } from '../agent-evals/agent-evals.service.js';
import { AgentSkillsService } from '../agent-skills/agent-skills.service.js';

class ToolCallDto {
  @IsUUID() tenantId!: string;
  @IsUUID() projectId!: string;
  @IsUUID() agentId!: string;
  @IsUUID() agentRunId!: string;
  @IsIn(['LLM', 'TOOL', 'RAG', 'TRANSCRIPTION', 'TTS', 'EXTERNAL_API']) kind!: ToolKind;
  @IsString() target!: string;
  @IsOptional() @IsInt() @Min(0) inputTokens?: number;
  @IsOptional() @IsInt() @Min(0) outputTokens?: number;
  @IsOptional() @IsInt() @Min(0) cacheReadTokens?: number;
  @IsOptional() @IsInt() @Min(0) cacheWriteTokens?: number;
  @IsInt() @Min(0) costMillicents!: number;
  @IsOptional() @IsInt() @Min(0) latencyMs?: number;
  @IsOptional() @IsIn(['OK', 'ERROR', 'TIMEOUT']) outcome?: ToolOutcome;
  @IsOptional() @IsString() errorMessage?: string;
  @IsOptional() @IsObject() metadata?: Record<string, unknown>;
  // Optional: the agent_skill_installs id when the tool came from a
  // skill installation. Bumps the per-skill usage daily counter.
  @IsOptional() @IsUUID() skillInstallId?: string;
}

class DeflectionDto {
  @IsUUID() tenantId!: string;
  @IsUUID() projectId!: string;
  @IsUUID() conversationId!: string;
  @IsOptional() @IsUUID() agentId?: string;
  @IsString() channel!: string;
  @IsIn(['AUTO_RESOLVED', 'HANDED_OFF', 'ABANDONED', 'NOT_HANDLED'])
  outcome!: DeflectionOutcome;
  @IsOptional() @IsIn(['LOW_CONFIDENCE', 'USER_REQUEST', 'GUARDRAIL', 'TIMEOUT'])
  handoffReason?: HandoffReason;
  @IsOptional() @IsInt() @Min(0) handleTimeMs?: number;
  @IsOptional() @IsInt() @Min(0) agentTurns?: number;
  @IsOptional() @IsInt() @Min(0) costCents?: number;
  @IsOptional() @IsUUID() terminalMessageId?: string;
}

class EvalCaseResultDto {
  @IsUUID() tenantId!: string;
  @IsUUID() runId!: string;
  @IsUUID() caseId!: string;
  @IsBoolean() passed!: boolean;
  @IsInt() @Min(0) score!: number;            // 0..1 stored as numeric
  @IsOptional() @IsObject() outputJson?: Record<string, unknown>;
  @IsOptional() @IsObject() rubricDiff?: Record<string, unknown>;
  @IsOptional() @IsInt() @Min(0) durationMs?: number;
}

class EvalRunFinishDto {
  @IsUUID() tenantId!: string;
  @IsUUID() runId!: string;
}

class RunFinishDto {
  @IsIn(['COMPLETED', 'FAILED', 'AWAITING_HUMAN']) status!:
    | 'COMPLETED'
    | 'FAILED'
    | 'AWAITING_HUMAN';
  @IsOptional() @IsInt() @Min(0) tokensUsed?: number;
  @IsOptional() @IsString() costUsd?: string;
  @IsOptional() @IsString() errorMessage?: string;
  @IsOptional() @IsObject() finalOutput?: Record<string, unknown>;
}

@ApiTags('agent-callback')
@Controller('internal/agent-callback')
export class AgentRunCallbackController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cost: AgentCostAttributionService,
    private readonly deflectionSvc: DeflectionMetricsService,
    private readonly evals: AgentEvalsService,
    private readonly skills: AgentSkillsService,
  ) {}

  // ---------- Tool / LLM / RAG / TTS calls --------------------------------

  @Post('tool-calls')
  @HttpCode(202)
  @ApiOperation({
    summary:
      'AI plane reports a single LLM/tool/RAG/TTS/external-API invocation. ' +
      'Bumps agent-cost-attribution (millicent precision) and, when a ' +
      'skillInstallId is supplied, the per-skill usage daily counter.',
  })
  async toolCall(
    @Headers('authorization') auth: string | undefined,
    @Body() dto: ToolCallDto,
  ) {
    assertCallbackAuth(auth);
    await this.cost.record({
      tenantId: dto.tenantId,
      projectId: dto.projectId,
      agentId: dto.agentId,
      agentRunId: dto.agentRunId,
      kind: dto.kind,
      target: dto.target,
      inputTokens: dto.inputTokens,
      outputTokens: dto.outputTokens,
      cacheReadTokens: dto.cacheReadTokens,
      cacheWriteTokens: dto.cacheWriteTokens,
      costMillicents: dto.costMillicents,
      latencyMs: dto.latencyMs,
      outcome: dto.outcome,
      errorMessage: dto.errorMessage,
      metadata: dto.metadata,
    });
    if (dto.skillInstallId) {
      await this.skills
        .recordInvocation({
          installId: dto.skillInstallId,
          success: (dto.outcome ?? 'OK') === 'OK',
          costMillicents: dto.costMillicents,
          latencyMs: dto.latencyMs,
        })
        .catch(() => undefined);
    }
    return { recorded: true };
  }

  // ---------- Conversation terminal outcome -------------------------------

  @Post('deflection')
  @HttpCode(202)
  @ApiOperation({
    summary:
      'Conversation reached a terminal state. Idempotent by conversationId ' +
      '— the AI plane can safely retry without double-counting.',
  })
  async deflection(
    @Headers('authorization') auth: string | undefined,
    @Body() dto: DeflectionDto,
  ) {
    assertCallbackAuth(auth);
    return this.deflectionSvc.record(dto);
  }

  // ---------- Eval run case results ---------------------------------------

  @Post('evals/case-result')
  @HttpCode(202)
  async evalCaseResult(
    @Headers('authorization') auth: string | undefined,
    @Body() dto: EvalCaseResultDto,
  ) {
    assertCallbackAuth(auth);
    if (dto.score < 0 || dto.score > 1) {
      throw new BadRequestException('score must be 0..1');
    }
    await this.evals.recordResult({
      tenantId: dto.tenantId,
      runId: dto.runId,
      caseId: dto.caseId,
      passed: dto.passed,
      score: dto.score,
      outputJson: dto.outputJson,
      rubricDiff: dto.rubricDiff,
      durationMs: dto.durationMs,
    });
    return { recorded: true };
  }

  @Post('evals/run-finish')
  @HttpCode(202)
  async evalRunFinish(
    @Headers('authorization') auth: string | undefined,
    @Body() dto: EvalRunFinishDto,
  ) {
    assertCallbackAuth(auth);
    return this.evals.finishRun({ tenantId: dto.tenantId, runId: dto.runId });
  }

  // ---------- Agent run final status --------------------------------------

  @Post('runs/:runId/finish')
  @HttpCode(202)
  @ApiOperation({
    summary:
      'Mark the underlying agent_runs row COMPLETED / FAILED / AWAITING_HUMAN ' +
      'with final tokens + cost. Synchronous companion to the Kafka path so ' +
      'the dashboard reflects truth immediately — Kafka still owns the durable ' +
      'audit trail.',
  })
  async finishRun(
    @Headers('authorization') auth: string | undefined,
    @Param('runId') runId: string,
    @Body() dto: RunFinishDto,
  ) {
    assertCallbackAuth(auth);
    const result = await this.prisma.$executeRawUnsafe(
      `UPDATE agent_runs
       SET status = $2,
           tokens_input = COALESCE($3, tokens_input),
           cost_micros_usd = COALESCE($4, cost_micros_usd),
           error_message = COALESCE($5, error_message),
           output_json = COALESCE($6::jsonb, output_json),
           finished_at = now()
       WHERE id = $1::uuid AND status = 'RUNNING'`,
      runId,
      dto.status,
      dto.tokensUsed ?? null,
      dto.costUsd ?? null,
      dto.errorMessage ?? null,
      dto.finalOutput ? JSON.stringify(dto.finalOutput) : null,
    );
    if (result === 0) {
      // Either unknown run or already finalized — the Kafka consumer
      // probably beat us. Don't error; idempotency wins.
      return { recorded: false, reason: 'not_running_or_unknown' };
    }
    return { recorded: true };
  }
}

function assertCallbackAuth(auth: string | undefined): void {
  const expected = process.env.AI_CALLBACK_TOKEN ?? 'dev-ai-callback-token';
  if (!auth || auth !== `Bearer ${expected}`) {
    throw new UnauthorizedException('invalid AI callback token');
  }
}
