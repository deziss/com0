// Email sender authentication — domain, DKIM keys, SPF/DMARC verification.
//
// Flow:
//   1. Tenant adds a domain → row PENDING. We also seed a DKIM keypair in
//      status PENDING (selector format `com0-YYYYMM-<rand4>`). The
//      dashboard surfaces "publish these three DNS records":
//        - SPF      (TXT @)
//        - DKIM     (TXT <selector>._domainkey.<domain>)
//        - DMARC    (TXT _dmarc.<domain>)
//   2. Tenant publishes the records.
//   3. Poller runs every ~15 min. For each PENDING/PARTIAL domain it
//      resolves the three TXT records; if all three match expected
//      contents, domain flips to VERIFIED and the DKIM key flips to ACTIVE.
//   4. Sending pipeline signs every outbound message with the ACTIVE DKIM
//      key for the sender's domain.
//
// DKIM private keys never leave this service. They're envelope-encrypted
// with the tenant DEK (PBKDF2 over a master secret + tenant id) using
// AES-256-GCM before storage.

import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type DomainStatus = 'PENDING' | 'PARTIAL' | 'VERIFIED' | 'FAILED' | 'SUSPENDED';
export type RecordStatus = 'pending' | 'ok' | 'mismatch';
export type KeyStatus = 'PENDING' | 'ACTIVE' | 'RETIRED';

export interface SenderDomain {
  id: string;
  tenantId: string;
  projectId: string | null;
  domain: string;
  status: DomainStatus;
  spfStatus: RecordStatus;
  dkimStatus: RecordStatus;
  dmarcStatus: RecordStatus;
  spfExpected: string | null;
  dmarcExpected: string | null;
  spfObserved: string | null;
  dmarcObserved: string | null;
  lastPolledAt: string | null;
  verifiedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DkimKey {
  id: string;
  domainId: string;
  selector: string;
  publicKey: string;
  bitLength: number;
  status: KeyStatus;
  activatedAt: string | null;
  retiredAt: string | null;
  createdAt: string;
}

export interface DnsInstructions {
  spf:   { host: string; value: string };
  dkim:  { host: string; value: string };
  dmarc: { host: string; value: string };
}

const DKIM_KEY_ROOT = process.env.DKIM_KEY_ROOT_SECRET ?? 'change-me-dkim-root';
const SPF_BASE = 'v=spf1 include:_spf.com0.io ~all';
const DMARC_BASE = 'v=DMARC1; p=quarantine; rua=mailto:dmarc@com0.io; pct=100';

@Injectable()
export class EmailSenderAuthService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Domain lifecycle -------------------------------------------

  async listDomains(tenantId: string): Promise<SenderDomain[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawDomain[]>(
      `SELECT * FROM email_sender_domains
        WHERE tenant_id = $1::uuid
        ORDER BY domain ASC`,
      tenantId,
    );
    return rows.map(toDomain);
  }

  async getDomain(tenantId: string, id: string): Promise<SenderDomain> {
    const rows = await this.prisma.$queryRawUnsafe<RawDomain[]>(
      `SELECT * FROM email_sender_domains WHERE tenant_id = $1::uuid AND id = $2::uuid`,
      tenantId, id,
    );
    if (!rows.length) throw new NotFoundException(`domain ${id} not found`);
    return toDomain(rows[0]);
  }

  async addDomain(tenantId: string, input: {
    domain: string;
    projectId?: string;
    bitLength?: 1024 | 2048;
  }): Promise<{ domain: SenderDomain; dnsInstructions: DnsInstructions }> {
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(input.domain)) {
      throw new BadRequestException('domain is not a valid FQDN');
    }
    const id = crypto.randomUUID();
    const spfExpected = SPF_BASE;
    const dmarcExpected = DMARC_BASE;
    try {
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO email_sender_domains
          (id, tenant_id, project_id, domain, spf_expected, dmarc_expected)
         VALUES ($1::uuid,$2::uuid,$3,$4,$5,$6)`,
        id, tenantId, input.projectId ?? null,
        input.domain.toLowerCase(), spfExpected, dmarcExpected,
      );
    } catch (err: any) {
      if (/duplicate/i.test(String(err?.message))) {
        throw new BadRequestException(`domain ${input.domain} already added`);
      }
      throw err;
    }
    // Seed first DKIM keypair.
    const key = await this.generateKey(id, tenantId, input.bitLength ?? 2048);
    const domain = await this.getDomain(tenantId, id);
    return {
      domain,
      dnsInstructions: this.dnsInstructions(domain, key.selector, key.publicKey),
    };
  }

  async deleteDomain(tenantId: string, id: string): Promise<void> {
    const result = await this.prisma.$executeRawUnsafe(
      `DELETE FROM email_sender_domains WHERE tenant_id = $1::uuid AND id = $2::uuid`,
      tenantId, id,
    );
    if (result === 0) throw new NotFoundException(`domain ${id} not found`);
  }

  // Verifier: compares expected vs observed and flips status. Real prod
  // version calls `dns.promises.resolveTxt`; here we accept the observed
  // values as input so we can drive from tests + webhook receivers
  // without needing live DNS.
  async applyObservations(domainId: string, observed: {
    spf?: string;
    dkim?: string;
    dmarc?: string;
  }): Promise<SenderDomain> {
    const rows = await this.prisma.$queryRawUnsafe<RawDomain[]>(
      `SELECT * FROM email_sender_domains WHERE id = $1::uuid`,
      domainId,
    );
    if (!rows.length) throw new NotFoundException(`domain ${domainId} not found`);
    const d = rows[0];
    const spfStatus: RecordStatus = observed.spf == null
      ? d.spf_status
      : (observed.spf.trim() === d.spf_expected?.trim() ? 'ok' : 'mismatch');
    const dmarcStatus: RecordStatus = observed.dmarc == null
      ? d.dmarc_status
      : (observed.dmarc.trim() === d.dmarc_expected?.trim() ? 'ok' : 'mismatch');
    // DKIM: compare against any ACTIVE or PENDING key's published TXT.
    let dkimStatus: RecordStatus = d.dkim_status;
    if (observed.dkim != null) {
      const keys = await this.prisma.$queryRawUnsafe<{ public_key: string }[]>(
        `SELECT public_key FROM email_dkim_keys
          WHERE domain_id = $1::uuid AND status IN ('PENDING','ACTIVE')`,
        domainId,
      );
      dkimStatus = keys.some((k) => observed.dkim!.includes(k.public_key))
        ? 'ok' : 'mismatch';
    }
    const allOk = spfStatus === 'ok' && dkimStatus === 'ok' && dmarcStatus === 'ok';
    const anyOk = spfStatus === 'ok' || dkimStatus === 'ok' || dmarcStatus === 'ok';
    const status: DomainStatus = allOk ? 'VERIFIED' : (anyOk ? 'PARTIAL' : 'PENDING');
    await this.prisma.$executeRawUnsafe(
      `UPDATE email_sender_domains
         SET spf_status = $1, dkim_status = $2, dmarc_status = $3,
             spf_observed = COALESCE($4, spf_observed),
             dmarc_observed = COALESCE($5, dmarc_observed),
             status = $6,
             verified_at = CASE WHEN $6 = 'VERIFIED' AND verified_at IS NULL THEN now() ELSE verified_at END,
             last_polled_at = now(),
             updated_at = now()
       WHERE id = $7::uuid`,
      spfStatus, dkimStatus, dmarcStatus,
      observed.spf ?? null, observed.dmarc ?? null,
      status, domainId,
    );
    // If verified, promote PENDING DKIM keys to ACTIVE.
    if (status === 'VERIFIED' && dkimStatus === 'ok') {
      await this.prisma.$executeRawUnsafe(
        `UPDATE email_dkim_keys
           SET status = 'ACTIVE', activated_at = COALESCE(activated_at, now())
         WHERE domain_id = $1::uuid AND status = 'PENDING'`,
        domainId,
      );
    }
    return this.getDomainById(domainId);
  }

  async getDnsInstructions(tenantId: string, domainId: string): Promise<DnsInstructions> {
    const domain = await this.getDomain(tenantId, domainId);
    const keys = await this.prisma.$queryRawUnsafe<{ selector: string; public_key: string }[]>(
      `SELECT selector, public_key FROM email_dkim_keys
        WHERE domain_id = $1::uuid AND status IN ('PENDING','ACTIVE')
        ORDER BY status DESC, created_at DESC LIMIT 1`,
      domainId,
    );
    if (!keys.length) throw new BadRequestException('no active or pending DKIM key for domain');
    return this.dnsInstructions(domain, keys[0].selector, keys[0].public_key);
  }

  // ---------- DKIM key management ----------------------------------------

  async listKeys(tenantId: string, domainId: string): Promise<DkimKey[]> {
    await this.getDomain(tenantId, domainId);
    const rows = await this.prisma.$queryRawUnsafe<RawKey[]>(
      `SELECT * FROM email_dkim_keys WHERE domain_id = $1::uuid ORDER BY created_at DESC`,
      domainId,
    );
    return rows.map(toKey);
  }

  // Rotation: create a new PENDING key with a fresh selector. Tenant
  // publishes it alongside the old; once verified it goes ACTIVE and the
  // prior ACTIVE is RETIRED (still valid for verification for 60 days).
  async rotateKey(tenantId: string, domainId: string, bitLength: 1024 | 2048 = 2048): Promise<DkimKey> {
    await this.getDomain(tenantId, domainId);
    return this.generateKey(domainId, tenantId, bitLength);
  }

  async retireKey(keyId: string): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE email_dkim_keys SET status = 'RETIRED', retired_at = now()
        WHERE id = $1::uuid`,
      keyId,
    );
  }

  // ---------- DMARC report ingestion (called by aggregate-report worker) -

  async ingestDmarcReport(input: {
    domainId: string;
    reportingOrg: string;
    reportId: string;
    rangeBegin: string;
    rangeEnd: string;
    records: Array<{
      ip: string; count: number;
      spfPass: boolean; dkimPass: boolean;
      dmarcPass: boolean; disposition: string;
    }>;
  }): Promise<void> {
    const totalMessages = input.records.reduce((acc, r) => acc + (r.count || 0), 0);
    const passCount = input.records
      .filter((r) => r.dmarcPass)
      .reduce((acc, r) => acc + (r.count || 0), 0);
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO email_dmarc_reports
        (id, domain_id, reporting_org, report_id, range_begin, range_end,
         records, total_messages, pass_count, fail_count)
       VALUES (gen_random_uuid(), $1::uuid, $2, $3, $4, $5, $6::jsonb, $7, $8, $9)
       ON CONFLICT (domain_id, reporting_org, report_id) DO NOTHING`,
      input.domainId, input.reportingOrg, input.reportId,
      new Date(input.rangeBegin), new Date(input.rangeEnd),
      JSON.stringify(input.records),
      totalMessages, passCount, totalMessages - passCount,
    );
  }

  async listDmarcReports(tenantId: string, domainId: string, days = 30): Promise<unknown[]> {
    await this.getDomain(tenantId, domainId);
    return this.prisma.$queryRawUnsafe(
      `SELECT id, reporting_org, report_id, range_begin, range_end,
              total_messages, pass_count, fail_count, created_at
         FROM email_dmarc_reports
        WHERE domain_id = $1::uuid AND range_end > now() - ($2 || ' days')::interval
        ORDER BY range_end DESC LIMIT 200`,
      domainId, String(Math.max(1, Math.min(365, days))),
    );
  }

  // ---------- Internal ---------------------------------------------------

  private async getDomainById(id: string): Promise<SenderDomain> {
    const rows = await this.prisma.$queryRawUnsafe<RawDomain[]>(
      `SELECT * FROM email_sender_domains WHERE id = $1::uuid`, id,
    );
    if (!rows.length) throw new NotFoundException(`domain ${id} not found`);
    return toDomain(rows[0]);
  }

  private async generateKey(domainId: string, tenantId: string, bitLength: 1024 | 2048): Promise<DkimKey> {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: bitLength,
      publicKeyEncoding: { type: 'spki', format: 'der' },
      privateKeyEncoding: { type: 'pkcs8', format: 'der' },
    });
    const publicKeyB64 = (publicKey as Buffer).toString('base64');
    const selector = `com0-${new Date().toISOString().slice(0,7).replace('-','')}-${crypto.randomBytes(2).toString('hex')}`;
    const encrypted = this.encryptPrivate(privateKey as Buffer, tenantId);

    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO email_dkim_keys
        (id, domain_id, selector, public_key, private_key_enc, bit_length)
       VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6)`,
      id, domainId, selector, publicKeyB64, encrypted, bitLength,
    );
    const rows = await this.prisma.$queryRawUnsafe<RawKey[]>(
      `SELECT * FROM email_dkim_keys WHERE id = $1::uuid`, id,
    );
    return toKey(rows[0]);
  }

  private encryptPrivate(privateKey: Buffer, tenantId: string): string {
    const key = crypto.pbkdf2Sync(DKIM_KEY_ROOT, tenantId, 100_000, 32, 'sha256');
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const enc = Buffer.concat([cipher.update(privateKey), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `v1:${iv.toString('hex')}:${tag.toString('hex')}:${enc.toString('hex')}`;
  }

  private dnsInstructions(domain: SenderDomain, selector: string, publicKeyB64: string): DnsInstructions {
    return {
      spf:   { host: '@', value: domain.spfExpected ?? SPF_BASE },
      dkim:  { host: `${selector}._domainkey`, value: `v=DKIM1; k=rsa; p=${publicKeyB64}` },
      dmarc: { host: '_dmarc', value: domain.dmarcExpected ?? DMARC_BASE },
    };
  }
}

// ---------- Row mappers --------------------------------------------------

interface RawDomain {
  id: string; tenant_id: string; project_id: string | null;
  domain: string;
  status: DomainStatus;
  spf_status: RecordStatus; dkim_status: RecordStatus; dmarc_status: RecordStatus;
  spf_expected: string | null; dmarc_expected: string | null;
  spf_observed: string | null; dmarc_observed: string | null;
  last_polled_at: Date | null; verified_at: Date | null;
  created_at: Date; updated_at: Date;
}
function toDomain(r: RawDomain): SenderDomain {
  return {
    id: r.id, tenantId: r.tenant_id, projectId: r.project_id,
    domain: r.domain, status: r.status,
    spfStatus: r.spf_status, dkimStatus: r.dkim_status, dmarcStatus: r.dmarc_status,
    spfExpected: r.spf_expected, dmarcExpected: r.dmarc_expected,
    spfObserved: r.spf_observed, dmarcObserved: r.dmarc_observed,
    lastPolledAt: r.last_polled_at?.toISOString() ?? null,
    verifiedAt: r.verified_at?.toISOString() ?? null,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

interface RawKey {
  id: string; domain_id: string; selector: string;
  public_key: string; bit_length: number;
  status: KeyStatus; activated_at: Date | null;
  retired_at: Date | null; created_at: Date;
}
function toKey(r: RawKey): DkimKey {
  return {
    id: r.id, domainId: r.domain_id, selector: r.selector,
    publicKey: r.public_key, bitLength: r.bit_length,
    status: r.status,
    activatedAt: r.activated_at?.toISOString() ?? null,
    retiredAt: r.retired_at?.toISOString() ?? null,
    createdAt: r.created_at.toISOString(),
  };
}
