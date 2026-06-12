import { Args, Field, ID, Int, ObjectType, Query, Resolver, registerEnumType } from '@nestjs/graphql';
import { UseGuards } from '@nestjs/common';
import { GqlAuthGuard } from '../auth/gql-auth.guard.js';
import { PrismaService } from '../common/prisma.service.js';
import { ChannelKindGql, MessageGql } from './types.js';

export enum ConversationStateGql {
  OPEN = 'OPEN',
  PENDING = 'PENDING',
  RESOLVED = 'RESOLVED',
  ARCHIVED = 'ARCHIVED',
}
registerEnumType(ConversationStateGql, { name: 'ConversationState' });

@ObjectType('ConversationContact')
class ConversationContactGql {
  @Field(() => ID, { nullable: true }) id?: string;
  @Field({ nullable: true }) email?: string;
  @Field({ nullable: true }) phoneE164?: string;
  @Field({ nullable: true }) firstName?: string;
  @Field({ nullable: true }) lastName?: string;
}

@ObjectType('Conversation')
class ConversationGql {
  @Field(() => ID) id!: string;
  @Field() projectId!: string;
  @Field(() => ChannelKindGql) primaryChannel!: ChannelKindGql;
  @Field(() => [ChannelKindGql]) participatingChannels!: ChannelKindGql[];
  @Field(() => ConversationStateGql) state!: ConversationStateGql;
  @Field({ nullable: true }) aiSummary?: string;
  @Field(() => [String]) intentLabels!: string[];
  @Field(() => [String]) topicLabels!: string[];
  @Field({ nullable: true }) sentimentScore?: number;
  @Field(() => ConversationContactGql, { nullable: true }) contact?: ConversationContactGql | null;
  @Field({ nullable: true }) firstResponseAt?: Date;
  @Field({ nullable: true }) resolvedAt?: Date;
  @Field() createdAt!: Date;
  @Field() updatedAt!: Date;
  @Field(() => Int) messageCount!: number;
}

@ObjectType('ConversationDetail')
class ConversationDetailGql {
  @Field(() => ConversationGql) conversation!: ConversationGql;
  @Field(() => [MessageGql]) messages!: MessageGql[];
}

@Resolver(() => ConversationGql)
@UseGuards(GqlAuthGuard)
export class ConversationResolver {
  constructor(private readonly prisma: PrismaService) {}

  @Query(() => [ConversationGql])
  async conversations(
    @Args('projectId') projectId: string,
    @Args('state', { type: () => ConversationStateGql, nullable: true }) state?: ConversationStateGql,
    @Args('limit', { type: () => Int, defaultValue: 50 }) limit = 50,
  ) {
    // `state` in the GraphQL surface maps to the `status` column. The
    // conversations table uses status (OPEN/PENDING/SNOOZED/RESOLVED/ARCHIVED).
    const params: unknown[] = [projectId, Math.min(Math.max(limit, 1), 200)];
    let statusClause = '';
    if (state) { params.push(state); statusClause = ` AND c.state::text = $${params.length}`; }
    return this.prisma.$queryRawUnsafe(
      `SELECT c.*,
              (SELECT COUNT(*)::int FROM conversation_messages cm WHERE cm.conversation_id = c.id) AS "messageCount",
              CASE WHEN ct.id IS NOT NULL THEN jsonb_build_object(
                'id', ct.id, 'email', ct.email, 'phoneE164', ct.phone_e164,
                'firstName', ct.first_name, 'lastName', ct.last_name
              ) ELSE NULL END AS contact
       FROM conversations c
       LEFT JOIN contacts ct ON ct.id = c.contact_id
       WHERE c.project_id = $1::uuid${statusClause}
       ORDER BY c.updated_at DESC
       LIMIT $2`,
      ...params,
    );
  }

  @Query(() => ConversationDetailGql, { nullable: true })
  async conversation(@Args('id') id: string) {
    const convs = await this.prisma.$queryRawUnsafe<Record<string, unknown>[]>(
      `SELECT c.*,
              (SELECT COUNT(*)::int FROM conversation_messages cm WHERE cm.conversation_id = c.id) AS "messageCount",
              CASE WHEN ct.id IS NOT NULL THEN jsonb_build_object(
                'id', ct.id, 'email', ct.email, 'phoneE164', ct.phone_e164,
                'firstName', ct.first_name, 'lastName', ct.last_name
              ) ELSE NULL END AS contact
       FROM conversations c
       LEFT JOIN contacts ct ON ct.id = c.contact_id
       WHERE c.id = $1::uuid LIMIT 1`,
      id,
    );
    const conv = convs[0];
    if (!conv) return null;
    const messages = await this.prisma.$queryRawUnsafe(
      `SELECT m.*
       FROM conversation_messages cm
       JOIN messages m ON m.id = cm.message_id
       WHERE cm.conversation_id = $1::uuid
       ORDER BY m.created_at ASC
       LIMIT 200`,
      id,
    );
    return { conversation: conv, messages };
  }
}
