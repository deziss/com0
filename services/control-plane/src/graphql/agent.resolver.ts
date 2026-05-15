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
import { AuthGuard } from '@nestjs/passport';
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
@UseGuards(AuthGuard('jwt'))
export class AgentResolver {
  constructor(private readonly prisma: PrismaService) {}

  @Query(() => [AIAgentGql])
  async agents(@Args('projectId') projectId: string) {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const rows = await this.prisma.aIAgent.findMany({
      where: { projectId },
      orderBy: { updatedAt: 'desc' },
      include: {
        _count: { select: { runs: { where: { startedAt: { gte: since } } } } },
      },
    });
    return rows.map((r) => ({ ...r, recentRunCount: r._count.runs }));
  }

  @Query(() => AIAgentGql, { nullable: true })
  async agent(@Args('id') id: string) {
    const row = await this.prisma.aIAgent.findUnique({
      where: { id },
      include: {
        _count: { select: { runs: true } },
      },
    });
    if (!row) return null;
    return { ...row, recentRunCount: row._count.runs };
  }

  @Query(() => [AgentRunGql])
  async agentRuns(
    @Args('agentId') agentId: string,
    @Args('limit', { type: () => Int, defaultValue: 50 }) limit = 50,
  ) {
    return this.prisma.agentRun.findMany({
      where: { agentId },
      orderBy: { startedAt: 'desc' },
      take: Math.min(Math.max(limit, 1), 200),
    });
  }
}
