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

interface ApiKeyRow {
  id: string;
  tenant_id: string;
  project_id: string | null;
  key_hash: string;
  scopes: string[];
  ip_allowlist: string[] | null;
  expires_at: Date | null;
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
    const random = randomBytes(28).toString('base64url');
    const prefix = `com0_${env}_${random.slice(0, 4)}`;
    const secret = `${prefix}_${random}`;
    const keyHash = await argon2.hash(secret, { type: argon2.argon2id });

    const [row] = await this.prisma.$queryRawUnsafe<
      { id: string; name: string; key_prefix: string }[]
    >(
      `INSERT INTO api_keys
         (tenant_id, project_id, scope, name, key_prefix, key_hash, scopes, created_by_id)
       VALUES ($1::uuid,$2::uuid,$8::"ApiKeyScope",$3,$4,$5,$6::text[],$7::uuid)
       RETURNING id, name, key_prefix`,
      input.tenantId,
      input.projectId,
      input.name,
      prefix,
      keyHash,
      input.permissions ?? [],
      input.createdById ?? null,
      input.projectId ? 'PROJECT' : 'TENANT'
    );

    return { id: row.id, name: row.name, prefix: row.key_prefix, secret };
  }

  /**
   * Verify an `Authorization: Bearer com0_live_xxxx_yyyy` token.
   * Returns the principal on success; updates last_used_at asynchronously.
   */
  async verify(rawSecret: string, ip?: string): Promise<ApiKeyPrincipal | null> {
    const prefixMatch = rawSecret.match(/^com0_(live|test)_[A-Za-z0-9_-]{4}/);
    if (!prefixMatch) return null;
    const keyPrefix = prefixMatch[0];

    const candidates = await this.prisma.$queryRawUnsafe<ApiKeyRow[]>(
      `SELECT id, tenant_id, project_id, key_hash, scopes, ip_allowlist, expires_at
       FROM api_keys
       WHERE key_prefix = $1 AND NOT revoked`,
      keyPrefix,
    );

    for (const k of candidates) {
      if (k.expires_at && k.expires_at < new Date()) continue;
      const allowlist = k.ip_allowlist ?? [];
      if (allowlist.length > 0 && ip && !allowlist.includes(ip)) continue;
      // eslint-disable-next-line no-await-in-loop
      const ok = await argon2.verify(k.key_hash, rawSecret);
      if (!ok) continue;

      this.prisma.$executeRawUnsafe(
        `UPDATE api_keys SET last_used_at = now(), last_used_ip = $2 WHERE id = $1`,
        k.id,
        ip ?? null,
      ).catch((err) => this.logger.warn(`api-key lastUsed update failed: ${err}`));

      return {
        apiKeyId: k.id,
        tenantId: k.tenant_id,
        projectId: k.project_id,
        permissions: k.scopes,
      };
    }
    return null;
  }

  async revoke(id: string) {
    await this.prisma.$executeRawUnsafe(
      `UPDATE api_keys SET revoked = TRUE, revoked_at = now(), updated_at = now()
       WHERE id = $1`,
      id,
    );
  }
}
