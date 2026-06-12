import { Args, Field, ID, ObjectType, Query, Resolver, registerEnumType } from '@nestjs/graphql';
import { UseGuards } from '@nestjs/common';
import { GqlAuthGuard } from '../auth/gql-auth.guard.js';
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
@UseGuards(GqlAuthGuard)
export class TemplateResolver {
  constructor(private readonly prisma: PrismaService) {}

  @Query(() => [MessageTemplateGql])
  async templates(@Args('projectId') projectId: string) {
    return this.prisma.$queryRawUnsafe(
      `SELECT mt.id, mt.slug, mt.name, mt.description, 'APPROVED' as status, mt.category, mt.tags,
         mt.project_id AS "projectId", 
         mt.active_version_id AS "activeVersionId",
         mt.created_at AS "createdAt", 
         mt.updated_at AS "updatedAt",
         COALESCE(
           (SELECT jsonb_agg(jsonb_build_object(
              'id', v.id, 'version', v.version,
              'aiGenerated', false, 'createdAt', v.created_at
            ) ORDER BY v.version DESC)
            FROM (SELECT * FROM template_versions WHERE template_id = mt.id
                  ORDER BY version DESC LIMIT 5) v), '[]'::jsonb
         ) AS versions
       FROM message_templates mt
       WHERE mt.project_id = $1::uuid AND mt.deleted_at IS NULL
       ORDER BY mt.updated_at DESC`,
      projectId,
    );
  }

  @Query(() => MessageTemplateGql, { nullable: true })
  async template(@Args('id') id: string) {
    const rows = await this.prisma.$queryRawUnsafe<unknown[]>(
      `SELECT mt.id, mt.slug, mt.name, mt.description, 'APPROVED' as status, mt.category, mt.tags,
         mt.project_id AS "projectId", 
         mt.active_version_id AS "activeVersionId",
         mt.created_at AS "createdAt", 
         mt.updated_at AS "updatedAt",
         COALESCE(
           (SELECT jsonb_agg(jsonb_build_object(
              'id', v.id, 'version', v.version,
              'aiGenerated', false, 'createdAt', v.created_at
            ) ORDER BY v.version DESC)
            FROM template_versions v WHERE v.template_id = mt.id), '[]'::jsonb
         ) AS versions
       FROM message_templates mt
       WHERE mt.id = $1::uuid LIMIT 1`,
      id,
    );
    return rows[0] ?? null;
  }
}
