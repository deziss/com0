import { Args, Query, Resolver } from '@nestjs/graphql';
import { UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { PrismaService } from '../common/prisma.service.js';
import { TenantGql, ProjectGql } from './types.js';

@Resolver(() => TenantGql)
@UseGuards(AuthGuard('jwt'))
export class TenantResolver {
  constructor(private readonly prisma: PrismaService) {}

  @Query(() => [TenantGql])
  async tenants() {
    return this.prisma.tenant.findMany({ where: { deletedAt: null }, orderBy: { createdAt: 'desc' } });
  }

  @Query(() => TenantGql, { nullable: true })
  async tenant(@Args('slug') slug: string) {
    return this.prisma.tenant.findUnique({ where: { slug } });
  }

  @Query(() => [ProjectGql])
  async projects(@Args('tenantId') tenantId: string) {
    return this.prisma.project.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: 'desc' },
    });
  }

  @Query(() => ProjectGql, { nullable: true })
  async project(@Args('tenantId') tenantId: string, @Args('slug') slug: string) {
    return this.prisma.project.findFirst({ where: { tenantId, slug, deletedAt: null } });
  }
}
