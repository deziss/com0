import { Args, Int, Query, Resolver, Subscription } from '@nestjs/graphql';
import { UseGuards, Inject } from '@nestjs/common';
import { GqlAuthGuard } from '../auth/gql-auth.guard.js';
import { PubSub } from 'graphql-subscriptions';
import { PrismaService } from '../common/prisma.service.js';
import { ChannelKindGql, MessageGql, MessageConnectionGql, OverviewMetricsGql } from './types.js';

export const PUB_SUB = Symbol('PUB_SUB');

@Resolver(() => MessageGql)
@UseGuards(GqlAuthGuard)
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
    const query = `SELECT * FROM messages
       WHERE project_id = $1::uuid
         AND ($2::text IS NULL OR channel::text = $2)
         AND ($3::uuid IS NULL OR created_at < (SELECT created_at FROM messages WHERE id = $3::uuid))
       ORDER BY created_at DESC
       LIMIT $4::int`;
    const items = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      query, 
      projectId, 
      channel ?? null, 
      cursor ?? null, 
      take + 1
    );
    const hasMore = items.length > take;
    const sliced = hasMore ? items.slice(0, take) : items;
    const mapped = sliced.map((row: any) => ({
      id: row.id,
      tenantId: row.tenant_id,
      projectId: row.project_id,
      channel: row.channel,
      status: row.status,
      toIdentifier: row.to_identifier,
      fromIdentifier: row.from_identifier,
      subject: row.rendered_json?.subject ?? row.payload_json?.subject ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      sentAt: row.sent_at,
      deliveredAt: row.delivered_at,
    }));
    return {
      items: mapped as unknown as MessageConnectionGql['items'],
      pageInfo: { hasMore, nextCursor: hasMore ? sliced[sliced.length - 1]?.id : undefined },
    };
  }

  @Query(() => MessageGql, { nullable: true })
  async message(@Args('id') id: string) {
    const rows = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT * FROM messages WHERE id = $1::uuid LIMIT 1`,
      id,
    );
    const row = rows[0];
    if (!row) return null;
    return {
      id: row.id,
      tenantId: row.tenant_id,
      projectId: row.project_id,
      channel: row.channel,
      status: row.status,
      toIdentifier: row.to_identifier,
      fromIdentifier: row.from_identifier,
      subject: row.rendered_json?.subject ?? row.payload_json?.subject ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      sentAt: row.sent_at,
      deliveredAt: row.delivered_at,
    };
  }

  @Query(() => OverviewMetricsGql)
  async overviewMetrics(@Args('projectId') projectId: string): Promise<OverviewMetricsGql> {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    type CountRow = { n: bigint };
    const countQuery = (direction: string, status?: string) => {
      return this.prisma.$queryRawUnsafe<CountRow[]>(
        `SELECT COUNT(*)::bigint AS n FROM messages
         WHERE project_id = $1::uuid 
           AND created_at >= $2::timestamptz 
           AND direction = $3
           AND ($4::text IS NULL OR status = $4)`,
        projectId, since, direction, status ?? null
      ).then((rows) => Number(rows[0]?.n ?? 0n));
    };
    const [sent, delivered, failed, inbound] = await Promise.all([
      countQuery('OUTBOUND'),
      countQuery('OUTBOUND', 'DELIVERED'),
      countQuery('OUTBOUND', 'FAILED'),
      countQuery('INBOUND'),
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
