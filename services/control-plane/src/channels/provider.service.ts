// ProjectChannelProvider service.
//
// This is where plaintext provider credentials enter the platform — every
// other code path reads them already-encrypted. We accept the JSON shape the
// customer's adapter expects (e.g. {accountSid, authToken} for Twilio,
// {apiKey} for SendGrid), JSON-serialize it, and hand it to SecretsService.
//
// The dispatchers see the encrypted columns directly; they call a sibling
// helper in shared-go to unwrap. (For the scaffold the dispatcher reads
// CRED env vars; once shared-go's secrets package lands, dispatchers will
// pull from the encrypted column instead.)

import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';
import { SecretsService } from '../secrets/secrets.service.js';

export interface UpsertProviderInput {
  tenantId: string;
  projectId: string;
  channel: string;            // EMAIL | SMS | ...
  provider: string;           // TWILIO | SENDGRID | META_WA_CLOUD | ...
  priority?: number;
  weight?: number;
  enabled?: boolean;
  credentials: Record<string, unknown>;
  config?: Record<string, unknown>;
}

@Injectable()
export class ProviderConfigService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly secrets: SecretsService,
  ) {}

  async upsert(input: UpsertProviderInput) {
    // Find or create the parent ProjectChannel row — channels are
    // implicitly enabled the first time a provider is added.
    const channel = await this.prisma.projectChannel.upsert({
      where: { projectId_channel: { projectId: input.projectId, channel: input.channel as never } },
      update: { enabled: true },
      create: {
        tenantId: input.tenantId,
        projectId: input.projectId,
        channel: input.channel as never,
        enabled: true,
      },
    });

    const blob = await this.secrets.encryptForTenant(
      input.tenantId,
      Buffer.from(JSON.stringify(input.credentials), 'utf8'),
    );

    return this.prisma.projectChannelProvider.create({
      data: {
        projectChannelId: channel.id,
        provider: input.provider as never,
        priority: input.priority ?? 100,
        weight: input.weight ?? 100,
        enabled: input.enabled ?? true,
        credentialsCipher: blob.cipher,
        credentialsIv: blob.iv,
        credentialsKid: blob.kid,
        configJson: (input.config ?? undefined) as any,
      },
    });
  }

  async list(tenantId: string, projectId: string) {
    return this.prisma.projectChannelProvider.findMany({
      where: { projectChannel: { tenantId, projectId } },
      include: { projectChannel: { select: { channel: true } } },
      orderBy: [{ projectChannel: { channel: 'asc' } }, { priority: 'asc' }],
    });
  }

  async revealCredentials(
    tenantId: string,
    projectId: string,
    providerId: string,
  ): Promise<Record<string, unknown>> {
    const row = await this.prisma.projectChannelProvider.findFirst({
      where: { id: providerId, projectChannel: { tenantId, projectId } },
    });
    if (!row) throw new NotFoundException('provider not found');
    const buf = await this.secrets.decryptForTenant(tenantId, {
      cipher: row.credentialsCipher,
      iv: row.credentialsIv,
      authTag: Buffer.alloc(0), // GCM auth tag stored alongside cipher in production
      kid: row.credentialsKid,
    });
    return JSON.parse(buf.toString('utf8')) as Record<string, unknown>;
  }

  async delete(tenantId: string, projectId: string, providerId: string) {
    const row = await this.prisma.projectChannelProvider.findFirst({
      where: { id: providerId, projectChannel: { tenantId, projectId } },
    });
    if (!row) throw new NotFoundException('provider not found');
    await this.prisma.projectChannelProvider.delete({ where: { id: providerId } });
  }
}
