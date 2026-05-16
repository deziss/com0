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
    return this.prisma.$queryRawUnsafe(
      `SELECT * FROM tenants WHERE deleted_at IS NULL ORDER BY created_at DESC`,
    );
  }

  @Query(() => TenantGql, { nullable: true })
  async tenant(@Args('slug') slug: string) {
    const rows = await this.prisma.$queryRawUnsafe<unknown[]>(
      `SELECT * FROM tenants WHERE slug = $1 AND deleted_at IS NULL LIMIT 1`,
      slug,
    );
    return rows[0] ?? null;
  }

  @Query(() => [ProjectGql])
  async projects(@Args('tenantId') tenantId: string) {
    return this.prisma.$queryRawUnsafe(
      `SELECT * FROM projects WHERE tenant_id = $1::uuid AND deleted_at IS NULL
       ORDER BY created_at DESC`,
      tenantId,
    );
  }

  @Query(() => ProjectGql, { nullable: true })
  async project(@Args('tenantId') tenantId: string, @Args('slug') slug: string) {
    const rows = await this.prisma.$queryRawUnsafe<unknown[]>(
      `SELECT * FROM projects WHERE tenant_id = $1::uuid AND slug = $2 AND deleted_at IS NULL LIMIT 1`,
      tenantId, slug,
    );
    return rows[0] ?? null;
  }
}
