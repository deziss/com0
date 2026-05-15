import { Injectable, NotFoundException } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export interface CreateWebhookInput {
  tenantId: string;
  projectId: string;
  name: string;
  url: string;
  topics: string[];
  format?: 'JSON' | 'CLOUDEVENTS';
  headers?: Record<string, string>;
}

@Injectable()
export class WebhookService {
  constructor(private readonly prisma: PrismaService) {}

  async create(input: CreateWebhookInput) {
    const signingSecret = `whsec_${randomBytes(32).toString('base64url')}`;
    return this.prisma.webhook.create({
      data: {
        tenantId: input.tenantId,
        projectId: input.projectId,
        name: input.name,
        url: input.url,
        topics: input.topics,
        signingSecret,
        format: input.format ?? 'JSON',
        headersJson: input.headers ?? undefined,
      },
    });
  }

  async list(tenantId: string, projectId: string) {
    return this.prisma.webhook.findMany({
      where: { tenantId, projectId },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        name: true,
        url: true,
        topics: true,
        format: true,
        enabled: true,
        consecutiveFails: true,
        circuitOpenUntil: true,
        lastDeliveryAt: true,
        createdAt: true,
      },
    });
  }

  async rotateSecret(tenantId: string, projectId: string, id: string) {
    const found = await this.prisma.webhook.findFirst({ where: { id, tenantId, projectId } });
    if (!found) throw new NotFoundException('webhook not found');
    const signingSecret = `whsec_${randomBytes(32).toString('base64url')}`;
    return this.prisma.webhook.update({ where: { id }, data: { signingSecret } });
  }

  async update(
    tenantId: string,
    projectId: string,
    id: string,
    patch: { url?: string; topics?: string[]; enabled?: boolean; headers?: Record<string, string> },
  ) {
    const found = await this.prisma.webhook.findFirst({ where: { id, tenantId, projectId } });
    if (!found) throw new NotFoundException('webhook not found');
    return this.prisma.webhook.update({
      where: { id },
      data: {
        url: patch.url,
        topics: patch.topics,
        enabled: patch.enabled,
        headersJson: patch.headers,
      },
    });
  }

  async delete(tenantId: string, projectId: string, id: string) {
    const found = await this.prisma.webhook.findFirst({ where: { id, tenantId, projectId } });
    if (!found) throw new NotFoundException('webhook not found');
    await this.prisma.webhook.delete({ where: { id } });
  }

  async listDeliveries(tenantId: string, projectId: string, webhookId: string, limit = 50) {
    const webhook = await this.prisma.webhook.findFirst({
      where: { id: webhookId, tenantId, projectId },
    });
    if (!webhook) throw new NotFoundException('webhook not found');
    return this.prisma.webhookDelivery.findMany({
      where: { webhookId },
      orderBy: { createdAt: 'desc' },
      take: Math.min(limit, 200),
      select: {
        id: true,
        topic: true,
        status: true,
        attempts: true,
        lastStatusCode: true,
        lastResponseMs: true,
        nextAttemptAt: true,
        succeededAt: true,
        createdAt: true,
        updatedAt: true,
      },
    });
  }

  async replayDelivery(tenantId: string, projectId: string, deliveryId: string) {
    const found = await this.prisma.webhookDelivery.findFirst({
      where: { id: deliveryId, webhook: { tenantId, projectId } },
      include: { webhook: true },
    });
    if (!found) throw new NotFoundException('delivery not found');
    // Reset to PENDING with attempt counter and let webhook-pump pick it up.
    return this.prisma.webhookDelivery.update({
      where: { id: deliveryId },
      data: {
        status: 'PENDING',
        attempts: 0,
        nextAttemptAt: new Date(),
        lastResponseBody: null,
      },
    });
  }
}
