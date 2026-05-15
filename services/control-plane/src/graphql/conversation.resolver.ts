import { Args, Field, ID, Int, ObjectType, Query, Resolver, registerEnumType } from '@nestjs/graphql';
import { UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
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
@UseGuards(AuthGuard('jwt'))
export class ConversationResolver {
  constructor(private readonly prisma: PrismaService) {}

  @Query(() => [ConversationGql])
  async conversations(
    @Args('projectId') projectId: string,
    @Args('state', { type: () => ConversationStateGql, nullable: true }) state?: ConversationStateGql,
    @Args('limit', { type: () => Int, defaultValue: 50 }) limit = 50,
  ) {
    const rows = await this.prisma.conversation.findMany({
      where: { projectId, ...(state ? { state } : {}) },
      orderBy: { updatedAt: 'desc' },
      take: Math.min(Math.max(limit, 1), 200),
      include: {
        contact: {
          select: { id: true, email: true, phoneE164: true, firstName: true, lastName: true },
        },
        _count: { select: { messages: true } },
      },
    });
    return rows.map((r) => ({
      ...r,
      messageCount: r._count.messages,
      contact: r.contact ?? null,
    }));
  }

  @Query(() => ConversationDetailGql, { nullable: true })
  async conversation(@Args('id') id: string) {
    const conv = await this.prisma.conversation.findUnique({
      where: { id },
      include: {
        contact: {
          select: { id: true, email: true, phoneE164: true, firstName: true, lastName: true },
        },
        _count: { select: { messages: true } },
      },
    });
    if (!conv) return null;
    const messages = await this.prisma.message.findMany({
      where: { conversationId: id },
      orderBy: { createdAt: 'asc' },
      take: 200,
    });
    return {
      conversation: { ...conv, messageCount: conv._count.messages, contact: conv.contact ?? null },
      messages,
    };
  }
}
