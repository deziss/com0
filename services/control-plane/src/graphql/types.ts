// GraphQL object types — code-first via @nestjs/graphql decorators.
// Mirrors a subset of the Prisma schema relevant to the dashboard.

import { Field, ID, Int, ObjectType, registerEnumType } from '@nestjs/graphql';

export enum ChannelKindGql {
  EMAIL = 'EMAIL',
  SMS = 'SMS',
  WHATSAPP = 'WHATSAPP',
  RCS = 'RCS',
  VOICE = 'VOICE',
  PUSH = 'PUSH',
  IN_APP = 'IN_APP',
  INSTAGRAM = 'INSTAGRAM',
  MESSENGER = 'MESSENGER',
  TELEGRAM = 'TELEGRAM',
  LINE = 'LINE',
  X_DM = 'X_DM',
  DISCORD = 'DISCORD',
  SLACK_DM = 'SLACK_DM',
}
registerEnumType(ChannelKindGql, { name: 'ChannelKind' });

export enum MessageStatusGql {
  QUEUED = 'QUEUED',
  SCHEDULED = 'SCHEDULED',
  DISPATCHING = 'DISPATCHING',
  SENT_TO_PROVIDER = 'SENT_TO_PROVIDER',
  DELIVERED = 'DELIVERED',
  READ = 'READ',
  CLICKED = 'CLICKED',
  FAILED = 'FAILED',
  EXPIRED = 'EXPIRED',
  CANCELLED = 'CANCELLED',
  RECEIVED = 'RECEIVED',
  PROCESSED = 'PROCESSED',
}
registerEnumType(MessageStatusGql, { name: 'MessageStatus' });

@ObjectType('Tenant')
export class TenantGql {
  @Field(() => ID) id!: string;
  @Field() slug!: string;
  @Field() name!: string;
  @Field() status!: string;
  @Field() region!: string;
  @Field() dataResidency!: string;
  @Field() createdAt!: Date;
}

@ObjectType('Project')
export class ProjectGql {
  @Field(() => ID) id!: string;
  @Field() tenantId!: string;
  @Field() slug!: string;
  @Field() name!: string;
  @Field() env!: string;
  @Field() createdAt!: Date;
  @Field() updatedAt!: Date;
}

@ObjectType('Message')
export class MessageGql {
  @Field(() => ID) id!: string;
  @Field() tenantId!: string;
  @Field() projectId!: string;
  @Field(() => ChannelKindGql) channel!: ChannelKindGql;
  @Field(() => MessageStatusGql) status!: MessageStatusGql;
  @Field({ nullable: true }) toIdentifier?: string;
  @Field({ nullable: true }) fromIdentifier?: string;
  @Field({ nullable: true }) subject?: string;
  @Field() createdAt!: Date;
  @Field() updatedAt!: Date;
  @Field({ nullable: true }) sentAt?: Date;
  @Field({ nullable: true }) deliveredAt?: Date;
}

@ObjectType('PageInfo')
export class PageInfoGql {
  @Field({ nullable: true }) nextCursor?: string;
  @Field() hasMore!: boolean;
}

@ObjectType('MessageConnection')
export class MessageConnectionGql {
  @Field(() => [MessageGql]) items!: MessageGql[];
  @Field(() => PageInfoGql) pageInfo!: PageInfoGql;
}

@ObjectType('OverviewMetrics')
export class OverviewMetricsGql {
  @Field(() => Int) sent24h!: number;
  @Field(() => Int) delivered24h!: number;
  @Field(() => Int) failed24h!: number;
  @Field(() => Int) inbound24h!: number;
  @Field() deliveryRatePct!: number;
  @Field() spendUsd24h!: number;
}
