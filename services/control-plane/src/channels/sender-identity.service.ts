import { Injectable, NotFoundException } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';
import type {
  ChannelKind as PrismaChannelKind,
  SenderKind as PrismaSenderKind,
  SenderStatus as PrismaSenderStatus,
} from '@com0/prisma';

export interface CreateSenderInput {
  tenantId: string;
  projectId: string;
  channel: PrismaChannelKind;
  kind: PrismaSenderKind;
  identifier: string;
  displayName?: string;
  countryCode?: string;
  capabilities?: string[];
  throughputTier?: string;
  lifecycle?: Record<string, unknown>;
}

@Injectable()
export class SenderIdentityService {
  constructor(private readonly prisma: PrismaService) {}

  async create(input: CreateSenderInput) {
    const initialStatus: PrismaSenderStatus =
      input.kind === 'EMAIL_DOMAIN' ? 'VERIFYING' : 'PENDING';
    const lifecycle =
      input.kind === 'EMAIL_DOMAIN'
        ? {
            ...input.lifecycle,
            // Generate DKIM/verify tokens up-front. Customer sees them in
            // the dashboard and adds the corresponding DNS records.
            dkimSelector: `com0-${randomBytes(4).toString('hex')}`,
            verificationToken: randomBytes(24).toString('hex'),
          }
        : input.lifecycle;

    return this.prisma.senderIdentity.create({
      data: {
        tenantId: input.tenantId,
        projectId: input.projectId,
        channel: input.channel,
        kind: input.kind,
        identifier: input.identifier,
        displayName: input.displayName ?? null,
        countryCode: input.countryCode ?? null,
        capabilities: input.capabilities ?? [],
        throughputTier: input.throughputTier ?? null,
        status: initialStatus,
        lifecycleJson: (lifecycle ?? undefined) as any,
      },
    });
  }

  async list(tenantId: string, projectId: string, channel?: PrismaChannelKind) {
    return this.prisma.senderIdentity.findMany({
      where: { tenantId, projectId, ...(channel ? { channel } : {}) },
      orderBy: [{ channel: 'asc' }, { createdAt: 'desc' }],
    });
  }

  async get(tenantId: string, projectId: string, id: string) {
    const found = await this.prisma.senderIdentity.findFirst({
      where: { id, tenantId, projectId },
    });
    if (!found) throw new NotFoundException('sender identity not found');
    return found;
  }

  async update(
    tenantId: string,
    projectId: string,
    id: string,
    patch: { displayName?: string | null; capabilities?: string[]; throughputTier?: string | null; status?: PrismaSenderStatus },
  ) {
    await this.get(tenantId, projectId, id);
    return this.prisma.senderIdentity.update({
      where: { id },
      data: {
        displayName: patch.displayName,
        capabilities: patch.capabilities,
        throughputTier: patch.throughputTier,
        status: patch.status,
      },
    });
  }

  /**
   * Marks a PENDING/VERIFYING sender as VERIFIED. Real DKIM/SPF/10DLC checks
   * run async in workers; this endpoint exists so dashboards (and automated
   * integration tests) can flip the bit once the upstream verification
   * completes. Production replaces with a per-channel verification flow.
   */
  async markVerified(tenantId: string, projectId: string, id: string) {
    await this.get(tenantId, projectId, id);
    return this.prisma.senderIdentity.update({
      where: { id },
      data: { status: 'VERIFIED' },
    });
  }

  async delete(tenantId: string, projectId: string, id: string) {
    await this.get(tenantId, projectId, id);
    await this.prisma.senderIdentity.delete({ where: { id } });
  }
}
