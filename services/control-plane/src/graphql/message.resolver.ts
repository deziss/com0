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
    const params: unknown[] = [projectId];
    const where: string[] = ['project_id = $1::uuid'];
    if (channel) { params.push(channel); where.push(`channel = $${params.length}`); }
    let cursorClause = '';
    if (cursor) {
      params.push(cursor);
      cursorClause = ` AND created_at < (SELECT created_at FROM messages WHERE id = $${params.length}::uuid)`;
    }
    params.push(take + 1);
    const items = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT * FROM messages
       WHERE ${where.join(' AND ')}${cursorClause}
       ORDER BY created_at DESC
       LIMIT $${params.length}`,
      ...params,
    );
    const hasMore = items.length > take;
    const sliced = hasMore ? items.slice(0, take) : items;
    return {
      items: sliced as unknown as MessageConnectionGql['items'],
      pageInfo: { hasMore, nextCursor: hasMore ? sliced[sliced.length - 1]?.id : undefined },
    };
  }

  @Query(() => MessageGql, { nullable: true })
  async message(@Args('id') id: string) {
    const rows = await this.prisma.$queryRawUnsafe<unknown[]>(
      `SELECT * FROM messages WHERE id = $1::uuid LIMIT 1`,
      id,
    );
    return rows[0] ?? null;
  }

  @Query(() => OverviewMetricsGql)
  async overviewMetrics(@Args('projectId') projectId: string): Promise<OverviewMetricsGql> {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    type CountRow = { n: bigint };
    const countQuery = (where: string, ...extra: unknown[]) =>
      this.prisma.$queryRawUnsafe<CountRow[]>(
        `SELECT COUNT(*)::bigint AS n FROM messages
         WHERE project_id = $1::uuid AND created_at >= $2::timestamptz ${where}`,
        projectId, since, ...extra,
      ).then((rows) => Number(rows[0]?.n ?? 0n));
    const [sent, delivered, failed, inbound] = await Promise.all([
      countQuery(`AND direction = 'OUTBOUND'`),
      countQuery(`AND direction = 'OUTBOUND' AND status = 'DELIVERED'`),
      countQuery(`AND direction = 'OUTBOUND' AND status = 'FAILED'`),
      countQuery(`AND direction = 'INBOUND'`),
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
