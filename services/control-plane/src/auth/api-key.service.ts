import { Injectable, Logger } from '@nestjs/common';
import * as argon2 from 'argon2';
import { randomBytes } from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export interface ApiKeyPrincipal {
  apiKeyId: string;
  tenantId: string;
  projectId: string | null;
  permissions: string[];
}

@Injectable()
export class ApiKeyService {
  private readonly logger = new Logger(ApiKeyService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Mint a new API key. Returns the *plaintext* secret once — caller is
   * responsible for displaying it to the user; we only persist the hash.
   */
  async create(input: {
    tenantId: string;
    projectId: string | null;
    name: string;
    permissions?: string[];
    createdById?: string;
    env?: 'live' | 'test';
  }) {
    const env = input.env ?? 'live';
    const random = randomBytes(28).toString('base64url'); // ~37 chars
    const prefix = `com0_${env}_${random.slice(0, 4)}`;
    const secret = `${prefix}_${random}`;
    const secretHash = await argon2.hash(secret, { type: argon2.argon2id });

    const row = await this.prisma.apiKey.create({
      data: {
        tenantId: input.tenantId,
        projectId: input.projectId,
        scope: input.projectId ? 'PROJECT' : 'TENANT',
        name: input.name,
        prefix,
        secretHash,
        permissions: input.permissions ?? [],
        createdById: input.createdById ?? null,
      },
    });

    return { id: row.id, name: row.name, prefix, secret };
  }

  /**
   * Verify an `Authorization: Bearer com0_live_xxxx_yyyy` token. Returns the
   * principal on success. Updates lastUsedAt asynchronously.
   */
  async verify(rawSecret: string, ip?: string): Promise<ApiKeyPrincipal | null> {
    const prefixMatch = rawSecret.match(/^com0_(live|test)_[A-Za-z0-9_-]{4}/);
    if (!prefixMatch) return null;
    const prefix = prefixMatch[0];
    const candidates = await this.prisma.apiKey.findMany({
      where: { prefix, revokedAt: null },
    });
    for (const k of candidates) {
      if (k.expiresAt && k.expiresAt < new Date()) continue;
      if (k.ipAllowlist.length > 0 && ip && !k.ipAllowlist.includes(ip)) continue;
      // eslint-disable-next-line no-await-in-loop
      const ok = await argon2.verify(k.secretHash, rawSecret);
      if (!ok) continue;
      this.prisma.apiKey
        .update({ where: { id: k.id }, data: { lastUsedAt: new Date(), lastUsedIp: ip ?? null } })
        .catch((err) => this.logger.warn(`api-key lastUsed update failed: ${err}`));
      return {
        apiKeyId: k.id,
        tenantId: k.tenantId,
        projectId: k.projectId,
        permissions: k.permissions,
      };
    }
    return null;
  }

  async revoke(id: string) {
    await this.prisma.apiKey.update({ where: { id }, data: { revokedAt: new Date() } });
  }
}
