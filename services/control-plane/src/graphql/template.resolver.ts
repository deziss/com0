import { Args, Field, ID, ObjectType, Query, Resolver, registerEnumType } from '@nestjs/graphql';
import { UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { PrismaService } from '../common/prisma.service.js';

export enum TemplateStatusGql {
  DRAFT = 'DRAFT',
  PENDING_APPROVAL = 'PENDING_APPROVAL',
  APPROVED = 'APPROVED',
  REJECTED = 'REJECTED',
  ARCHIVED = 'ARCHIVED',
}
registerEnumType(TemplateStatusGql, { name: 'TemplateStatus' });

@ObjectType('TemplateVersion')
class TemplateVersionGql {
  @Field(() => ID) id!: string;
  @Field() version!: number;
  @Field({ nullable: true }) engine?: string;
  @Field() aiGenerated!: boolean;
  @Field() createdAt!: Date;
}

@ObjectType('MessageTemplate')
class MessageTemplateGql {
  @Field(() => ID) id!: string;
  @Field() projectId!: string;
  @Field() slug!: string;
  @Field() name!: string;
  @Field({ nullable: true }) description?: string;
  @Field(() => TemplateStatusGql) status!: TemplateStatusGql;
  @Field({ nullable: true }) category?: string;
  @Field(() => [String]) tags!: string[];
  @Field({ nullable: true }) activeVersionId?: string;
  @Field() createdAt!: Date;
  @Field() updatedAt!: Date;
  @Field(() => [TemplateVersionGql]) versions!: TemplateVersionGql[];
}

@Resolver(() => MessageTemplateGql)
@UseGuards(AuthGuard('jwt'))
export class TemplateResolver {
  constructor(private readonly prisma: PrismaService) {}

  @Query(() => [MessageTemplateGql])
  async templates(@Args('projectId') projectId: string) {
    return this.prisma.messageTemplate.findMany({
      where: { projectId, deletedAt: null },
      orderBy: { updatedAt: 'desc' },
      include: {
        versions: {
          orderBy: { version: 'desc' },
          take: 5,
          select: { id: true, version: true, engine: true, aiGenerated: true, createdAt: true },
        },
      },
    });
  }

  @Query(() => MessageTemplateGql, { nullable: true })
  async template(@Args('id') id: string) {
    return this.prisma.messageTemplate.findUnique({
      where: { id },
      include: {
        versions: { orderBy: { version: 'desc' } },
      },
    });
  }
}
