import { Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@com0/prisma';
import { PrismaService } from '../common/prisma.service.js';

export interface UpsertContactInput {
  externalId?: string;
  email?: string;
  phoneE164?: string;
  whatsappE164?: string;
  firstName?: string;
  lastName?: string;
  locale?: string;
  timezone?: string;
  attributes?: Record<string, unknown>;
  consent?: {
    email?: boolean;
    sms?: boolean;
    whatsapp?: boolean;
    push?: boolean;
    voice?: boolean;
  };
}

@Injectable()
export class ContactService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Idempotent contact upsert. Resolution order for matching an existing
   * record:
   *
   *   1. (project, externalId)        — strongest signal, customer-supplied id
   *   2. (project, email | phoneE164) — most-recent match
   *
   * If nothing matches, a new row is inserted.
   */
  async upsert(tenantId: string, projectId: string, input: UpsertContactInput) {
    const consent = {
      consentEmail: input.consent?.email ?? undefined,
      consentSms: input.consent?.sms ?? undefined,
      consentWhatsapp: input.consent?.whatsapp ?? undefined,
      consentPush: input.consent?.push ?? undefined,
      consentVoice: input.consent?.voice ?? undefined,
    };

    let existing = input.externalId
      ? await this.prisma.contact.findUnique({
          where: { projectId_externalId: { projectId, externalId: input.externalId } },
        })
      : null;
    if (!existing && (input.email || input.phoneE164)) {
      existing = await this.prisma.contact.findFirst({
        where: {
          projectId,
          OR: [
            input.email ? { email: input.email } : undefined,
            input.phoneE164 ? { phoneE164: input.phoneE164 } : undefined,
          ].filter(Boolean) as Prisma.ContactWhereInput[],
          deletedAt: null,
        },
        orderBy: { updatedAt: 'desc' },
      });
    }

    if (existing) {
      return this.prisma.contact.update({
        where: { id: existing.id },
        data: {
          externalId: input.externalId ?? existing.externalId ?? undefined,
          email: input.email ?? existing.email ?? undefined,
          phoneE164: input.phoneE164 ?? existing.phoneE164 ?? undefined,
          whatsappE164: input.whatsappE164 ?? existing.whatsappE164 ?? undefined,
          firstName: input.firstName ?? existing.firstName ?? undefined,
          lastName: input.lastName ?? existing.lastName ?? undefined,
          locale: input.locale ?? existing.locale ?? undefined,
          timezone: input.timezone ?? existing.timezone ?? undefined,
          attributesJson: (input.attributes
            ? { ...((existing.attributesJson as object | null) ?? {}), ...input.attributes }
            : undefined) as any,
          ...consent,
        },
      });
    }

    return this.prisma.contact.create({
      data: {
        tenantId,
        projectId,
        externalId: input.externalId,
        email: input.email,
        phoneE164: input.phoneE164,
        whatsappE164: input.whatsappE164,
        firstName: input.firstName,
        lastName: input.lastName,
        locale: input.locale,
        timezone: input.timezone,
        attributesJson: (input.attributes ?? undefined) as any,
        ...consent,
      },
    });
  }

  async list(
    tenantId: string,
    projectId: string,
    opts: { limit?: number; cursor?: string; search?: string } = {},
  ) {
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
    const where: Prisma.ContactWhereInput = {
      tenantId,
      projectId,
      deletedAt: null,
      ...(opts.search
        ? {
            OR: [
              { email: { contains: opts.search, mode: 'insensitive' } },
              { phoneE164: { contains: opts.search } },
              { firstName: { contains: opts.search, mode: 'insensitive' } },
              { lastName: { contains: opts.search, mode: 'insensitive' } },
              { externalId: { contains: opts.search } },
            ],
          }
        : {}),
    };
    const items = await this.prisma.contact.findMany({
      where,
      take: limit + 1,
      ...(opts.cursor ? { skip: 1, cursor: { id: opts.cursor } } : {}),
      orderBy: { updatedAt: 'desc' },
    });
    const hasMore = items.length > limit;
    const sliced = hasMore ? items.slice(0, limit) : items;
    return {
      items: sliced,
      nextCursor: hasMore ? sliced[sliced.length - 1]?.id : null,
    };
  }

  async get(tenantId: string, projectId: string, id: string) {
    const found = await this.prisma.contact.findFirst({
      where: { id, tenantId, projectId, deletedAt: null },
    });
    if (!found) throw new NotFoundException('contact not found');
    return found;
  }

  async update(tenantId: string, projectId: string, id: string, patch: UpsertContactInput) {
    await this.get(tenantId, projectId, id);
    return this.upsert(tenantId, projectId, patch);
  }

  async softDelete(tenantId: string, projectId: string, id: string) {
    await this.get(tenantId, projectId, id);
    await this.prisma.contact.update({ where: { id }, data: { deletedAt: new Date() } });
  }

  async suppress(
    tenantId: string,
    projectId: string,
    channel: 'EMAIL' | 'SMS' | 'WHATSAPP' | 'PUSH' | 'VOICE',
    identifier: string,
    reason: string,
  ) {
    return this.prisma.suppressionEntry.upsert({
      where: { projectId_channel_identifier: { projectId, channel, identifier } },
      update: { reason },
      create: { tenantId, projectId, channel, identifier, reason },
    });
  }
}
