import { Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

@Injectable()
export class ProjectService {
  constructor(private readonly prisma: PrismaService) {}

  async create(tenantId: string, input: { slug: string; name: string; env?: 'DEVELOPMENT' | 'STAGING' | 'PRODUCTION' }) {
    return this.prisma.project.create({
      data: {
        tenantId,
        slug: input.slug,
        name: input.name,
        env: input.env ?? 'DEVELOPMENT',
        webhookSecret: randomBytes(32).toString('base64url'),
      },
    });
  }

  async list(tenantId: string) {
    return this.prisma.project.findMany({
      where: { tenantId, deletedAt: null },
      orderBy: { createdAt: 'desc' },
    });
  }

  async get(tenantId: string, id: string) {
    return this.prisma.project.findFirst({ where: { id, tenantId, deletedAt: null } });
  }
}
