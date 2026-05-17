import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';
import { Audit } from '../audit/audit.interceptor.js';

@Injectable()
export class EmailDomainAuthService {
  constructor(private readonly prisma: PrismaService) {}

  // ── Domains ───────────────────────────────────────────────────────────────

  async listDomains(projectId: string) {
    return this.prisma.$queryRawUnsafe<any[]>(
      `SELECT d.id, d.domain, d.status, d.last_checked_at, d.created_at,
              COUNT(r.id)::int                                   AS total_records,
              COUNT(r.id) FILTER (WHERE r.is_verified)::int     AS verified_records
         FROM email_sender_domains d
    LEFT JOIN email_dns_records r ON r.domain_id = d.id
        WHERE d.project_id = $1
        GROUP BY d.id ORDER BY d.domain`,
      projectId,
    );
  }

  async getDomain(id: string, projectId: string) {
    const [domain] = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT * FROM email_sender_domains WHERE id = $1 AND project_id = $2`, id, projectId,
    );
    if (!domain) throw new NotFoundException('Sender domain not found');
    const records = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT id, record_type, host, value, priority, ttl_seconds,
              is_verified, verified_at, last_checked_at, failure_reason
         FROM email_dns_records WHERE domain_id = $1 ORDER BY record_type, host`,
      id,
    );
    return { ...domain, records };
  }

  @Audit('EMAIL_DOMAIN_ADD', { resourceType: 'EMAIL_DOMAIN' })
  async addDomain(projectId: string, tenantId: string, domain: string) {
    domain = domain.toLowerCase().trim();
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `INSERT INTO email_sender_domains (project_id, tenant_id, domain)
       VALUES ($1,$2,$3)
       ON CONFLICT (project_id, domain) DO UPDATE SET updated_at = now()
       RETURNING *`,
      projectId, tenantId, domain,
    );
    // Provision standard DNS records
    await this._provisionDnsRecords(row.id, domain);
    return this.getDomain(row.id, projectId);
  }

  private async _provisionDnsRecords(domainId: string, domain: string) {
    // Generate a DKIM key pair
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding:  { type: 'spki',  format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const selector = `com0-${Date.now().toString(36)}`;
    const pubKeyB64 = publicKey
      .replace(/-----BEGIN PUBLIC KEY-----/, '')
      .replace(/-----END PUBLIC KEY-----/, '')
      .replace(/\n/g, '')
      .trim();

    // DKIM
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO email_dns_records (domain_id, record_type, host, value)
       VALUES ($1,'DKIM',$2,$3)`,
      domainId,
      `${selector}._domainkey.${domain}`,
      `v=DKIM1; k=rsa; p=${pubKeyB64}`,
    );
    // Store key pair
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO email_dkim_keys
         (domain_id, selector, public_key, private_key_enc, key_size)
       VALUES ($1,$2,$3,$4,2048)`,
      domainId, selector, publicKey,
      Buffer.from(privateKey, 'utf8'),
    );
    // SPF
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO email_dns_records (domain_id, record_type, host, value)
       VALUES ($1,'SPF',$2,$3)`,
      domainId, domain, 'v=spf1 include:_spf.com0.io ~all',
    );
    // DMARC
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO email_dns_records (domain_id, record_type, host, value)
       VALUES ($1,'DMARC',$2,$3)`,
      domainId,
      `_dmarc.${domain}`,
      `v=DMARC1; p=none; rua=mailto:dmarc-reports@com0.io; ruf=mailto:dmarc-reports@com0.io`,
    );
  }

  // ── Verification polling ──────────────────────────────────────────────────

  async verifyDomain(id: string, projectId: string) {
    const domain = await this.getDomain(id, projectId);
    const results: Array<{ recordId: string; passed: boolean; actual?: string }> = [];

    for (const record of domain.records) {
      // Stub: real impl does dns.resolveTxt / dns.resolveMx and compares values
      const passed = false;
      const actual = '';
      results.push({ recordId: record.id, passed, actual });

      await this.prisma.$executeRawUnsafe(
        `UPDATE email_dns_records
            SET is_verified = $2, last_checked_at = now(),
                verified_at = CASE WHEN $2 THEN now() ELSE verified_at END,
                failure_reason = CASE WHEN NOT $2 THEN 'DNS lookup returned no match' ELSE NULL END
          WHERE id = $1`, record.id, passed,
      );
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO email_domain_check_log
           (domain_id, record_id, passed, actual_value) VALUES ($1,$2,$3,$4)`,
        id, record.id, passed, actual || null,
      );
    }

    const allPassed = results.every(r => r.passed);
    await this.prisma.$executeRawUnsafe(
      `UPDATE email_sender_domains
          SET status = $2, last_checked_at = now(), updated_at = now()
        WHERE id = $1`,
      id, allPassed ? 'VERIFIED' : 'FAILED',
    );
    return { domainId: id, allPassed, results };
  }

  async sweepPendingVerifications() {
    const domains = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT d.id, d.project_id FROM email_sender_domains d
        WHERE d.status IN ('PENDING','FAILED')
          AND (d.last_checked_at IS NULL OR d.last_checked_at < now() - interval '30 minutes')
        LIMIT 50`,
    );
    const outcomes: any[] = [];
    for (const d of domains) {
      try {
        const result = await this.verifyDomain(d.id, d.project_id);
        outcomes.push(result);
      } catch { /* skip on transient DNS errors */ }
    }
    return { checked: domains.length, outcomes };
  }

  // ── DKIM rotation ─────────────────────────────────────────────────────────

  async rotateDkimKey(domainId: string, projectId: string) {
    const domain = await this.getDomain(domainId, projectId);
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding:  { type: 'spki',  format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const selector = `com0-${Date.now().toString(36)}`;
    const pubKeyB64 = publicKey
      .replace(/-----BEGIN PUBLIC KEY-----/, '')
      .replace(/-----END PUBLIC KEY-----/, '')
      .replace(/\n/g, '').trim();

    // Mark old active keys as ROTATING
    await this.prisma.$executeRawUnsafe(
      `UPDATE email_dkim_keys SET status = 'ROTATING', rotated_at = now()
        WHERE domain_id = $1 AND status = 'ACTIVE'`, domainId,
    );
    const [newKey] = await this.prisma.$queryRawUnsafe<any[]>(
      `INSERT INTO email_dkim_keys
         (domain_id, selector, public_key, private_key_enc, key_size)
       VALUES ($1,$2,$3,$4,2048) RETURNING id, selector`,
      domainId, selector, publicKey, Buffer.from(privateKey, 'utf8'),
    );
    // Add new DNS record
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO email_dns_records (domain_id, record_type, host, value)
       VALUES ($1,'DKIM',$2,$3)`,
      domainId,
      `${selector}._domainkey.${domain.domain}`,
      `v=DKIM1; k=rsa; p=${pubKeyB64}`,
    );
    return { newSelector: selector, keyId: newKey.id };
  }
}
