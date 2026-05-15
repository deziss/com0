import { Args, Int, Query, Resolver, Subscription } from '@nestjs/graphql';
import { UseGuards, Inject } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { PubSub } from 'graphql-subscriptions';
import { PrismaService } from '../common/prisma.service.js';
import { ChannelKindGql, MessageGql, MessageConnectionGql, OverviewMetricsGql } from './types.js';

export const PUB_SUB = Symbol('PUB_SUB');

@Resolver(() => MessageGql)
@UseGuards(AuthGuard('jwt'))
export class MessageResolver {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(PUB_SUB) private readonly pubsub: PubSub,
  ) {}

  @Query(() => MessageConnectionGql)
  async messages(
    @Args('projectId') projectId: string,
    @Args('limit', { type: () => Int, nullable: true, defaultValue: 50 }) limit: number,
    @Args('cursor', { nullable: true }) cursor?: string,
    @Args('channel', { type: () => ChannelKindGql, nullable: true }) channel?: ChannelKindGql,
  ): Promise<MessageConnectionGql> {
    const take = Math.min(Math.max(limit, 1), 200);
    const items = await this.prisma.message.findMany({
      where: {
        projectId,
        ...(channel ? { channel } : {}),
      },
      take: take + 1,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
      orderBy: { createdAt: 'desc' },
    });
    const hasMore = items.length > take;
    const sliced = hasMore ? items.slice(0, take) : items;
    return {
      items: sliced as unknown as MessageConnectionGql['items'],
      pageInfo: { hasMore, nextCursor: hasMore ? sliced[sliced.length - 1]?.id : undefined },
    };
  }

  @Query(() => MessageGql, { nullable: true })
  async message(@Args('id') id: string) {
    return this.prisma.message.findUnique({ where: { id } });
  }

  @Query(() => OverviewMetricsGql)
  async overviewMetrics(@Args('projectId') projectId: string): Promise<OverviewMetricsGql> {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const [sent, delivered, failed, inbound] = await Promise.all([
      this.prisma.message.count({
        where: { projectId, direction: 'OUTBOUND', createdAt: { gte: since } },
      }),
      this.prisma.message.count({
        where: { projectId, direction: 'OUTBOUND', status: 'DELIVERED', createdAt: { gte: since } },
      }),
      this.prisma.message.count({
        where: { projectId, direction: 'OUTBOUND', status: 'FAILED', createdAt: { gte: since } },
      }),
      this.prisma.message.count({
        where: { projectId, direction: 'INBOUND', createdAt: { gte: since } },
      }),
    ]);
    const rate = sent === 0 ? 0 : (delivered / sent) * 100;
    // Spend rolls up via UsageRecord; placeholder until that aggregator lands.
    return {
      sent24h: sent,
      delivered24h: delivered,
      failed24h: failed,
      inbound24h: inbound,
      deliveryRatePct: Math.round(rate * 100) / 100,
      spendUsd24h: 0,
    };
  }

  /**
   * Live stream of message status changes for a project. Emits when the
   * outbox publisher (or any future internal producer) calls
   * `pubsub.publish('message.updated', { projectId, message })`.
   */
  @Subscription(() => MessageGql, {
    name: 'messageUpdated',
    filter: (payload: { projectId: string }, variables: { projectId: string }) =>
      payload.projectId === variables.projectId,
    resolve: (payload: { message: MessageGql }) => payload.message,
  })
  messageUpdated(@Args('projectId') _projectId: string) {
    return this.pubsub.asyncIterator('message.updated');
  }
}
