// KEK provider abstraction.
//
// We use envelope encryption: every tenant has its own data-encryption key
// (DEK) used to AES-GCM-encrypt provider credentials. The DEK itself is
// wrapped (encrypted) by a key-encryption key (KEK) held in a managed KMS
// — AWS KMS in production, a local file in dev/self-host, optionally
// HashiCorp Vault. The wrapped DEK is stored on the tenant row; the
// plaintext DEK is decrypted on demand and cached in-process for 5 minutes
// so we don't hit KMS on every send.
//
// Why bother:
//
//   - Compromised DB → attacker has wrapped DEKs but no KEK → no plaintext.
//   - Per-tenant DEK → revoke one tenant's keys without impacting others.
//   - KMS rotation → re-wrap DEKs in place; encrypted creds untouched.
//
// Real provider rollouts (AWS / Vault) follow the same Provider interface;
// only LocalKEK is shipped here for the scaffold.

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { Logger } from '@nestjs/common';

export interface WrappedKey {
  kid: string;            // KEK id used to wrap (audit trail; supports rotation)
  ciphertext: Buffer;     // wrapped DEK
  iv: Buffer;             // IV used during wrap
  algorithm: 'AES-256-GCM';
  authTag: Buffer;        // GCM auth tag
}

export interface KEKProvider {
  /** Identifier of the *currently active* KEK — written to WrappedKey.kid. */
  activeKeyId(): string;
  /** Encrypt (wrap) a plaintext DEK. */
  wrap(plaintext: Buffer): Promise<WrappedKey>;
  /** Decrypt (unwrap) a previously wrapped DEK. Must support older kids
   *  during rotation windows. */
  unwrap(w: WrappedKey): Promise<Buffer>;
}

/**
 * LocalKEK — base64-encoded 32-byte key from ENCRYPTION_KEY env var.
 *
 * For production replace with AWSKEK (KMS) or VaultKEK; the WrappedKey shape
 * stays the same so existing rows continue to unwrap.
 */
export class LocalKEK implements KEKProvider {
  private readonly log = new Logger(LocalKEK.name);
  private readonly key: Buffer;
  private readonly id: string;

  constructor(rawKey: string, id = 'local-dev-key') {
    const buf = Buffer.from(rawKey, 'base64');
    if (buf.length !== 32) {
      // Allow a 32+ char raw string too — make a deterministic 32-byte key.
      const padded = Buffer.alloc(32);
      Buffer.from(rawKey).copy(padded);
      this.key = padded.subarray(0, 32);
      this.log.warn(
        'ENCRYPTION_KEY is not a 32-byte base64 value — using a derived key. ' +
          'Set a real key for production: openssl rand -base64 32',
      );
    } else {
      this.key = buf;
    }
    this.id = id;
  }

  activeKeyId(): string {
    return this.id;
  }

  async wrap(plaintext: Buffer): Promise<WrappedKey> {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return {
      kid: this.id,
      ciphertext,
      iv,
      algorithm: 'AES-256-GCM',
      authTag: cipher.getAuthTag(),
    };
  }

  async unwrap(w: WrappedKey): Promise<Buffer> {
    if (w.kid !== this.id) {
      throw new Error(`unwrap: KEK id ${w.kid} not available (active: ${this.id})`);
    }
    const decipher = createDecipheriv('aes-256-gcm', this.key, w.iv);
    decipher.setAuthTag(w.authTag);
    return Buffer.concat([decipher.update(w.ciphertext), decipher.final()]);
  }
}
