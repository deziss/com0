import { Args, Query, Resolver } from '@nestjs/graphql';
import { UseGuards } from '@nestjs/common';
import { GqlAuthGuard } from '../auth/gql-auth.guard.js';
import { PrismaService } from '../common/prisma.service.js';
import { TenantGql, ProjectGql } from './types.js';

@Resolver(() => TenantGql)
@UseGuards(GqlAuthGuard)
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

  private async resolveTenantId(tenantId: string): Promise<string> {
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(tenantId);
    if (isUuid) {
      return tenantId;
    }
    const rows = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM tenants WHERE slug = $1 AND deleted_at IS NULL LIMIT 1`,
      tenantId,
    );
    if (!rows[0]) {
      throw new Error(`Tenant not found: ${tenantId}`);
    }
    return rows[0].id;
  }

  @Query(() => [ProjectGql])
  async projects(@Args('tenantId') tenantId: string) {
    const resolvedId = await this.resolveTenantId(tenantId);
    return this.prisma.$queryRawUnsafe(
      `SELECT * FROM projects WHERE tenant_id = $1::uuid AND deleted_at IS NULL
       ORDER BY created_at DESC`,
      resolvedId,
    );
  }

  @Query(() => ProjectGql, { nullable: true })
  async project(@Args('tenantId') tenantId: string, @Args('slug') slug: string) {
    const resolvedId = await this.resolveTenantId(tenantId);
    const rows = await this.prisma.$queryRawUnsafe<unknown[]>(
      `SELECT * FROM projects WHERE tenant_id = $1::uuid AND slug = $2 AND deleted_at IS NULL LIMIT 1`,
      resolvedId, slug,
    );
    return rows[0] ?? null;
  }
}
