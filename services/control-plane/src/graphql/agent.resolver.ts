import {
  Args,
  Field,
  ID,
  Int,
  ObjectType,
  Query,
  Resolver,
  registerEnumType,
} from '@nestjs/graphql';
import { UseGuards } from '@nestjs/common';
import { GqlAuthGuard } from '../auth/gql-auth.guard.js';
import { PrismaService } from '../common/prisma.service.js';

export enum AgentKindGql {
  AUTORESPONDER = 'AUTORESPONDER',
  IVR_VOICE = 'IVR_VOICE',
  COPILOT = 'COPILOT',
  WORKFLOW = 'WORKFLOW',
  CLASSIFIER = 'CLASSIFIER',
}
registerEnumType(AgentKindGql, { name: 'AgentKind' });

export enum AgentRunStatusGql {
  RUNNING = 'RUNNING',
  COMPLETED = 'COMPLETED',
  FAILED = 'FAILED',
  TIMED_OUT = 'TIMED_OUT',
  ABORTED = 'ABORTED',
  AWAITING_HUMAN = 'AWAITING_HUMAN',
}
registerEnumType(AgentRunStatusGql, { name: 'AgentRunStatus' });

@ObjectType('AIAgent')
class AIAgentGql {
  @Field(() => ID) id!: string;
  @Field() projectId!: string;
  @Field() slug!: string;
  @Field() name!: string;
  @Field({ nullable: true }) description?: string;
  @Field(() => AgentKindGql) kind!: AgentKindGql;
  @Field() modelRef!: string;
  @Field() enabled!: boolean;
  @Field(() => [String]) allowedTools!: string[];
  @Field(() => [String]) channels!: string[];
  @Field() createdAt!: Date;
  @Field() updatedAt!: Date;
  @Field(() => Int) recentRunCount!: number;
}

@ObjectType('AgentRun')
class AgentRunGql {
  @Field(() => ID) id!: string;
  @Field() agentId!: string;
  @Field(() => AgentRunStatusGql) status!: AgentRunStatusGql;
  @Field({ nullable: true }) triggerSource?: string;
  @Field({ nullable: true }) errorMessage?: string;
  @Field(() => Int) tokensInput!: number;
  @Field(() => Int) tokensOutput!: number;
  @Field() startedAt!: Date;
  @Field({ nullable: true }) finishedAt?: Date;
}

@Resolver(() => AIAgentGql)
@UseGuards(GqlAuthGuard)
export class AgentResolver {
  constructor(private readonly prisma: PrismaService) {}

  @Query(() => [AIAgentGql])
  async agents(@Args('projectId') projectId: string) {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    return this.prisma.$queryRawUnsafe(
      `SELECT a.*,
              (SELECT COUNT(*)::int FROM agent_runs r
               WHERE r.agent_id = a.id AND r.started_at >= $2::timestamptz) AS "recentRunCount"
       FROM ai_agents a
       WHERE a.project_id = $1::uuid AND a.deleted_at IS NULL
       ORDER BY a.updated_at DESC`,
      projectId, since,
    );
  }

  @Query(() => AIAgentGql, { nullable: true })
  async agent(@Args('id') id: string) {
    const rows = await this.prisma.$queryRawUnsafe<unknown[]>(
      `SELECT a.*,
              (SELECT COUNT(*)::int FROM agent_runs r WHERE r.agent_id = a.id) AS "recentRunCount"
       FROM ai_agents a
       WHERE a.id = $1::uuid AND a.deleted_at IS NULL LIMIT 1`,
      id,
    );
    return rows[0] ?? null;
  }

  @Query(() => [AgentRunGql])
  async agentRuns(
    @Args('agentId') agentId: string,
    @Args('limit', { type: () => Int, defaultValue: 50 }) limit = 50,
  ) {
    return this.prisma.$queryRawUnsafe(
      `SELECT * FROM agent_runs
       WHERE agent_id = $1::uuid
       ORDER BY started_at DESC
       LIMIT $2`,
      agentId, Math.min(Math.max(limit, 1), 200),
    );
  }
}
