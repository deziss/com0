import { Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@com0/prisma';
import { PrismaService } from '../common/prisma.service.js';

@Injectable()
export class TenantService {
  constructor(private readonly prisma: PrismaService) {}

  async create(input: { ownerUserId: string; name: string; slug: string; region?: string }) {
    return this.prisma.$transaction(async (tx) => {
      const tenant = await tx.tenant.create({
        data: {
          name: input.name,
          slug: input.slug,
          status: 'ACTIVE',
          region: input.region ?? 'us-east-1',
        },
      });
      await tx.tenantMember.create({
        data: {
          tenantId: tenant.id,
          userId: input.ownerUserId,
          role: 'SUPERADMIN',
          acceptedAt: new Date(),
        },
      });
      return tenant;
    });
  }

  async listForUser(userId: string) {
    return this.prisma.tenantMember.findMany({
      where: { userId },
      include: { tenant: true },
    });
  }

  async getBySlug(slug: string) {
    const tenant = await this.prisma.tenant.findUnique({ where: { slug } });
    if (!tenant) throw new NotFoundException('tenant not found');
    return tenant;
  }

  async update(id: string, patch: Prisma.TenantUpdateInput) {
    return this.prisma.tenant.update({ where: { id }, data: patch });
  }
}
