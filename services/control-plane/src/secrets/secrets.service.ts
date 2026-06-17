// SecretsService — high-level encryption gateway used by every code path
// that touches provider credentials.
//
// Public API is a tiny pair:
//
//   enc = await secrets.encryptForTenant(tenantId, plaintext)
//   pt  = await secrets.decryptForTenant(tenantId, enc)
//
// Internally we do envelope encryption (AES-256-GCM, per-tenant DEK,
// KEK-wrapped on the tenant row). The DEK lives in-process behind a TTL
// cache so steady-state sends don't go anywhere near KMS.
//
// Storage shape on the tenant row (all bytea):
//
//   dek_cipher    — wrapped DEK
//   dek_iv        — IV used to wrap
//   dek_kid       — KEK id used (e.g. 'local-dev-key', 'aws-kms:alias/com0/p1')
//   dek_auth_tag  — GCM auth tag from wrap
//
// Stored on rows that hold ciphertext (e.g. project_channel_providers):
//
//   credentials_cipher  — bytea, AES-256-GCM ciphertext
//   credentials_iv      — bytea, 12 bytes
//   credentials_kid     — TEXT, the kid the DEK was wrapped under
//                         (used at unwrap time to pick the right KEK)
//
// These columns already exist on `project_channel_providers` in the Prisma
// schema; the migration to add the four `dek_*` columns to `tenants` is
// shipped alongside this service.

import { Injectable, Logger, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';
import { LocalKEK, type KEKProvider, type WrappedKey } from './kek-provider.js';

export interface DekStatus {
  provisioned: boolean;
  kid: string | null;
  hipaaEnabled: boolean;
  /** If hipaaEnabled=true and provisioned=false, credential writes are blocked. */
  blocked: boolean;
}

export interface EncryptedBlob {
  cipher: Buffer;
  iv: Buffer;
  authTag: Buffer;
  kid: string; // kid the DEK is wrapped under
}

interface CachedDEK {
  key: Buffer;
  expiresAt: number;
}

const DEK_CACHE_TTL_MS = 5 * 60 * 1000;

@Injectable()
export class SecretsService implements OnModuleInit {
  private readonly log = new Logger(SecretsService.name);
  private kek!: KEKProvider;
  private readonly cache = new Map<string, CachedDEK>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly cfg: ConfigService,
  ) {}

  onModuleInit() {
    const provider = this.cfg.get<string>('KMS_PROVIDER', 'local');
    if (provider === 'local') {
      const keyMaterial = this.cfg.getOrThrow<string>('ENCRYPTION_KEY');
      this.kek = new LocalKEK(keyMaterial, this.cfg.get<string>('KMS_KEY_ID', 'local-dev-key'));
      this.log.log(`secrets: using LocalKEK (${this.kek.activeKeyId()})`);
    } else {
      // AWS KMS / Vault providers slot in here. Same KEKProvider interface
      // means encryptForTenant / decryptForTenant don't change.
      throw new Error(
        `secrets: KMS_PROVIDER=${provider} not implemented yet — use 'local' for now`,
      );
    }
  }

  /**
   * Encrypt a plaintext credential for a tenant. The DEK is created on
   * first use and stored wrapped on the tenant row.
   */
  async encryptForTenant(tenantId: string, plaintext: Buffer | string): Promise<EncryptedBlob> {
    const dek = await this.dekFor(tenantId);
    const buf = typeof plaintext === 'string' ? Buffer.from(plaintext, 'utf8') : plaintext;
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', dek.key, iv);
    const ct = Buffer.concat([cipher.update(buf), cipher.final()]);
    return {
      cipher: ct,
      iv,
      authTag: cipher.getAuthTag(),
      kid: dek.kid,
    };
  }

  async decryptForTenant(tenantId: string, blob: EncryptedBlob): Promise<Buffer> {
    const dek = await this.dekFor(tenantId);
    if (dek.kid !== blob.kid) {
      // Tenant was rewrapped under a new KEK after this row was written.
      // We still have the wrapped DEK on disk for the old kid in audit
      // history — production reads that via a versioned dek table. The
      // scaffold treats this as a hard error rather than silently using
      // the wrong key.
      throw new Error(
        `decryptForTenant: DEK kid mismatch (row=${blob.kid}, current=${dek.kid}) — re-encrypt this row.`,
      );
    }
    const decipher = createDecipheriv('aes-256-gcm', dek.key, blob.iv);
    decipher.setAuthTag(blob.authTag);
    return Buffer.concat([decipher.update(blob.cipher), decipher.final()]);
  }

  /**
   * Re-wrap every tenant's DEK under a new KEK. Run during KEK rotation.
   * Doesn't touch the encrypted cred rows — those still decrypt under the
   * unchanged DEK. (DEK rotation is a separate, more expensive operation
   * because it requires re-encrypting every credentials_cipher row.)
   */
  async rotateKEK(): Promise<{ rotated: number }> {
    // Clear the cache so the next request reads the freshly-wrapped DEK.
    this.cache.clear();
    // Production migrates rows in batches with a worker; in the scaffold
    // we read them all eagerly. Fine at low tenant counts.
    const tenants = await this.prisma.$queryRawUnsafe<
      Array<{ id: string; dek_cipher: Buffer; dek_iv: Buffer; dek_kid: string; dek_auth_tag: Buffer }>
    >(
      `SELECT id, dek_cipher, dek_iv, dek_kid, dek_auth_tag FROM tenants WHERE dek_cipher IS NOT NULL`,
    );
    let rotated = 0;
    for (const t of tenants) {
      const wrapped: WrappedKey = {
        ciphertext: t.dek_cipher,
        iv: t.dek_iv,
        kid: t.dek_kid,
        algorithm: 'AES-256-GCM',
        authTag: t.dek_auth_tag,
      };
      const plaintextDEK = await this.kek.unwrap(wrapped);
      const newWrapped = await this.kek.wrap(plaintextDEK);
      await this.prisma.$executeRawUnsafe(
        `UPDATE tenants SET dek_cipher = $1, dek_iv = $2, dek_kid = $3, dek_auth_tag = $4 WHERE id = $5`,
        newWrapped.ciphertext,
        newWrapped.iv,
        newWrapped.kid,
        newWrapped.authTag,
        t.id,
      );
      rotated++;
    }
    this.log.log(`secrets: rotated ${rotated} tenant DEKs to ${this.kek.activeKeyId()}`);
    return { rotated };
  }

  // ------------------------------------------------------------------ public admin helpers

  /**
   * Return DEK status for a tenant — used by the admin endpoint and by the
   * compliance-posture worker when building the HIPAA evidence snapshot.
   */
  async dekStatus(tenantId: string): Promise<DekStatus> {
    const rows = await this.prisma.$queryRawUnsafe<
      Array<{ hipaa_enabled: boolean; dek_kid: string | null }>
    >(
      `SELECT COALESCE(hipaa_enabled, FALSE) AS hipaa_enabled, dek_kid FROM tenants WHERE id = $1::uuid LIMIT 1`,
      tenantId,
    );
    const row = rows[0] ?? { hipaa_enabled: false, dek_kid: null };
    const provisioned = row.dek_kid != null;
    return {
      provisioned,
      kid: row.dek_kid,
      hipaaEnabled: row.hipaa_enabled,
      blocked: row.hipaa_enabled && !provisioned,
    };
  }

  /**
   * Explicitly provision a DEK for a tenant.  Idempotent — if a DEK is
   * already stored this is a no-op that returns the existing kid.
   *
   * HIPAA tenants must have a DEK provisioned before `encryptForTenant` is
   * callable.  Call this endpoint once during HIPAA on-boarding (or during
   * BYOK key-material setup when AWS KMS / Vault is wired in).
   */
  async provisionDek(tenantId: string): Promise<{ kid: string; alreadyExisted: boolean }> {
    const rows = await this.prisma.$queryRawUnsafe<
      Array<{ dek_cipher: Buffer | null; dek_kid: string | null }>
    >(`SELECT dek_cipher, dek_kid FROM tenants WHERE id = $1::uuid LIMIT 1`, tenantId);
    const row = rows[0];
    if (row?.dek_cipher && row.dek_kid) {
      return { kid: row.dek_kid, alreadyExisted: true };
    }
    const dek = randomBytes(32);
    const wrapped = await this.kek.wrap(dek);
    await this.prisma.$executeRawUnsafe(
      `UPDATE tenants
         SET dek_cipher = $1, dek_iv = $2, dek_kid = $3, dek_auth_tag = $4
       WHERE id = $5::uuid`,
      wrapped.ciphertext,
      wrapped.iv,
      wrapped.kid,
      wrapped.authTag,
      tenantId,
    );
    const now = Date.now();
    this.cache.set(tenantId, { key: dek, expiresAt: now + DEK_CACHE_TTL_MS });
    this.log.log(`secrets: provisioned DEK for tenant ${tenantId} under kid ${wrapped.kid}`);
    return { kid: wrapped.kid, alreadyExisted: false };
  }

  // ------------------------------------------------------------------ helpers

  private async dekFor(tenantId: string): Promise<{ key: Buffer; kid: string }> {
    const now = Date.now();
    const cached = this.cache.get(tenantId);
    if (cached && cached.expiresAt > now) {
      return { key: cached.key, kid: this.kek.activeKeyId() };
    }

    const rows = await this.prisma.$queryRawUnsafe<
      Array<{
        hipaa_enabled: boolean;
        dek_cipher: Buffer | null;
        dek_iv: Buffer | null;
        dek_kid: string | null;
        dek_auth_tag: Buffer | null;
      }>
    >(
      `SELECT COALESCE(hipaa_enabled, FALSE) AS hipaa_enabled,
              dek_cipher, dek_iv, dek_kid, dek_auth_tag
       FROM   tenants WHERE id = $1::uuid LIMIT 1`,
      tenantId,
    );
    const row = rows[0];
    if (row?.dek_cipher && row.dek_iv && row.dek_kid && row.dek_auth_tag) {
      const wrapped: WrappedKey = {
        ciphertext: row.dek_cipher,
        iv: row.dek_iv,
        kid: row.dek_kid,
        algorithm: 'AES-256-GCM',
        authTag: row.dek_auth_tag,
      };
      const key = await this.kek.unwrap(wrapped);
      this.cache.set(tenantId, { key, expiresAt: now + DEK_CACHE_TTL_MS });
      return { key, kid: row.dek_kid };
    }

    // BYOK gate: HIPAA tenants must have a DEK explicitly provisioned via
    // POST /admin/tenants/:id/dek/provision before any encrypted credentials
    // can be stored. Auto-mint is blocked to prevent PHI inadvertently landing
    // under a platform-managed key without admin acknowledgement.
    if (row?.hipaa_enabled) {
      throw new ServiceUnavailableException(
        `Tenant ${tenantId} has hipaa_enabled=true but no DEK has been provisioned. ` +
        `Call POST /admin/tenants/${tenantId}/dek/provision (or configure BYOK) before storing credentials.`,
      );
    }

    // Non-HIPAA tenant first write — auto-mint a DEK.
    const dek = randomBytes(32);
    const wrapped = await this.kek.wrap(dek);
    await this.prisma.$executeRawUnsafe(
      `UPDATE tenants
         SET dek_cipher = $1, dek_iv = $2, dek_kid = $3, dek_auth_tag = $4
       WHERE id = $5::uuid`,
      wrapped.ciphertext,
      wrapped.iv,
      wrapped.kid,
      wrapped.authTag,
      tenantId,
    );
    this.cache.set(tenantId, { key: dek, expiresAt: now + DEK_CACHE_TTL_MS });
    this.log.log(`secrets: minted DEK for tenant ${tenantId} under kid ${wrapped.kid}`);
    return { key: dek, kid: wrapped.kid };
  }
}
