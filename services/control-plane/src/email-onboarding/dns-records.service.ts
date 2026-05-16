// Email-domain DNS onboarding helper.
//
// When a customer adds a sending domain we need three DNS records to
// land before they can send to a real inbox:
//
//   1. DKIM TXT  at  <selector>._domainkey.<domain>
//      "v=DKIM1; k=rsa; p=<base64 public key>"
//
//   2. SPF  TXT  at  <domain>
//      "v=spf1 include:_spf.com0.dev ~all"   (or merged with existing record)
//
//   3. DMARC TXT at  _dmarc.<domain>
//      "v=DMARC1; p=none; rua=mailto:dmarc@<domain>"      (recommended; not required)
//
// The dns-verifier service polls for these records and flips the
// SenderIdentity status to VERIFIED once DKIM + SPF land. This service
// is the dashboard's view: given a sender id, return everything the
// operator needs to copy into their DNS provider, plus the live state
// (have we observed each record yet?).
//
// Why not generate the keypair lazily on first send: customers want a
// "5 minutes from sign-up to a delivered email" experience, and DNS
// propagation is the long pole. We pre-generate the DKIM keypair the
// moment the domain is added so they can paste records immediately.

import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type CheckStatus = 'OK' | 'MISSING' | 'WRONG' | 'CHECKING';

export interface DnsRecord {
  type: 'TXT' | 'CNAME' | 'MX';
  name: string;             // host part (with or without trailing dot)
  value: string;
  ttl: number;
  required: boolean;
  description: string;
  status: CheckStatus;
  lastChecked: string | null;
  failureReason: string | null;
}

export interface SenderDnsState {
  senderId: string;
  identifier: string;       // the email domain
  selector: string;
  status: 'PENDING' | 'VERIFYING' | 'VERIFIED' | 'ACTIVE' | 'SUSPENDED' | string;
  dkim: DnsRecord;
  spf: DnsRecord;
  dmarc: DnsRecord;
  ready: boolean;           // DKIM + SPF both OK → ready to send
  nextStep: string;         // human-readable hint for the dashboard CTA
}

@Injectable()
export class DnsRecordsService {
  constructor(private readonly prisma: PrismaService) {}

  // Bootstraps a brand-new sender domain: generates the DKIM keypair,
  // picks a selector, persists the public key + selector on the
  // SenderIdentity row's lifecycleJson. The dns-verifier worker
  // discovers the row via `status = PENDING` and starts polling.
  async addDomain(input: {
    tenantId: string;
    projectId: string;
    domain: string;
  }): Promise<SenderDnsState> {
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(input.domain)) {
      throw new BadRequestException('domain must be a valid hostname');
    }
    const selector = `com0-${shortHash(input.domain)}`;
    const { publicKey, privateKey } = generateRsaKeyPair();

    const [sender] = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `INSERT INTO sender_identities
         (tenant_id, project_id, kind, display_name, address, status, config_json)
       VALUES ($1::uuid, $2::uuid, 'EMAIL_DOMAIN', $3, $3, 'PENDING', $4::jsonb)
       RETURNING id`,
      input.tenantId,
      input.projectId,
      input.domain.toLowerCase(),
      JSON.stringify({
        dkimSelector: selector,
        dkimPublicKey: publicKey,
        // Private key wrapped through the secrets service in
        // production. For dev we hold it directly so the local
        // signer works without a KMS round-trip.
        dkimPrivateKey: privateKey,
        checks: {},
      }),
    );
    return this.state(input.tenantId, input.projectId, sender!.id);
  }

  // Read the live DNS-verifier state and render it for the dashboard.
  // We do not perform DNS lookups here — that's the verifier's job. We
  // simply project the verifier's results.
  async state(tenantId: string, projectId: string, senderId: string): Promise<SenderDnsState> {
    type Row = { id: string; kind: string; address: string; status: string; config_json: unknown };
    const [sender] = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id, kind, address, status, config_json
       FROM sender_identities
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND project_id = $3::uuid
         AND kind LIKE 'EMAIL%' LIMIT 1`,
      senderId, tenantId, projectId,
    );
    if (!sender) throw new NotFoundException('sender not found');
    if (sender.kind !== 'EMAIL_DOMAIN') {
      throw new BadRequestException('DNS records only apply to email-domain senders');
    }
    const lifecycle = (sender.config_json ?? {}) as Record<string, unknown>;
    const selector = String(lifecycle.dkimSelector ?? '');
    const publicKey = String(lifecycle.dkimPublicKey ?? '');
    const checks = (lifecycle.checks ?? {}) as Record<
      string,
      { ok?: boolean; reason?: string; checkedAt?: string }
    >;
    const domain = sender.address;

    const dkim: DnsRecord = {
      type: 'TXT',
      name: `${selector}._domainkey.${domain}`,
      value: `v=DKIM1; k=rsa; p=${publicKey}`,
      ttl: 3600,
      required: true,
      description:
        'Authenticates that this domain authorized us to send. Without it, most providers ' +
        'will route to spam or refuse the message outright.',
      status: derive(checks.dkim),
      lastChecked: checks.dkim?.checkedAt ?? null,
      failureReason: checks.dkim?.reason ?? null,
    };
    const spf: DnsRecord = {
      type: 'TXT',
      name: domain,
      value: `v=spf1 include:_spf.com0.dev ~all`,
      ttl: 3600,
      required: true,
      description:
        'Authorizes our outbound IPs to send for your domain. If you already have an SPF ' +
        'record, merge the include — only one v=spf1 line is allowed per domain.',
      status: derive(checks.spf),
      lastChecked: checks.spf?.checkedAt ?? null,
      failureReason: checks.spf?.reason ?? null,
    };
    const dmarc: DnsRecord = {
      type: 'TXT',
      name: `_dmarc.${domain}`,
      value: `v=DMARC1; p=none; rua=mailto:dmarc@${domain}`,
      ttl: 3600,
      required: false,
      description:
        'Optional but recommended. Tells receivers what to do with messages that fail SPF ' +
        'or DKIM, and where to send aggregate reports. Start with p=none and tighten over time.',
      status: derive(checks.dmarc),
      lastChecked: checks.dmarc?.checkedAt ?? null,
      failureReason: checks.dmarc?.reason ?? null,
    };
    const ready = dkim.status === 'OK' && spf.status === 'OK';
    const nextStep = ready
      ? 'Ready to send. We will keep polling DNS so any drift is surfaced immediately.'
      : !dkim.lastChecked
        ? 'Add the records to your DNS provider. We re-check every 60 seconds.'
        : dkim.status !== 'OK'
          ? `DKIM failing: ${dkim.failureReason ?? 'TXT record not found at the selector host.'}`
          : `SPF failing: ${spf.failureReason ?? 'TXT not found or missing the include directive.'}`;

    return {
      senderId: sender.id,
      identifier: sender.address,
      selector,
      status: sender.status,
      dkim,
      spf,
      dmarc,
      ready,
      nextStep,
    };
  }

  // Force a re-check ahead of the verifier's next sweep. The dashboard
  // calls this when the operator clicks "Re-check now" so they see the
  // result without waiting up to 60 seconds.
  async forceCheck(tenantId: string, projectId: string, senderId: string): Promise<SenderDnsState> {
    type Row = { config_json: unknown };
    const [sender] = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT config_json FROM sender_identities
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND project_id = $3::uuid
         AND kind LIKE 'EMAIL%' LIMIT 1`,
      senderId, tenantId, projectId,
    );
    if (!sender) throw new NotFoundException('sender not found');
    const lifecycle = (sender.config_json ?? {}) as Record<string, unknown>;
    await this.prisma.$executeRawUnsafe(
      `UPDATE sender_identities SET config_json = $2::jsonb, updated_at = now() WHERE id = $1::uuid`,
      senderId,
      JSON.stringify({ ...lifecycle, recheckRequestedAt: new Date().toISOString() }),
    );
    return this.state(tenantId, projectId, senderId);
  }

  // Render copy-pastable ZONE FILE entries — the format DNS providers
  // that accept a paste (Cloudflare, Route53 import) expect.
  async zoneFile(tenantId: string, projectId: string, senderId: string): Promise<string> {
    const s = await this.state(tenantId, projectId, senderId);
    const records = [s.dkim, s.spf, s.dmarc];
    const lines: string[] = [
      `; Com0 email sender setup for ${s.identifier}`,
      `; Generated ${new Date().toISOString()}`,
    ];
    for (const r of records) {
      // BIND zone file syntax: TXT records must be quoted; long values
      // are split into 255-char chunks per RFC 1035.
      const chunks = chunkString(r.value, 255).map((c) => `"${c.replace(/"/g, '\\"')}"`).join(' ');
      lines.push(`${r.name}.    ${r.ttl}    IN    ${r.type}    ${chunks}`);
    }
    return lines.join('\n') + '\n';
  }
}

// ---------- Helpers ---------------------------------------------------------

function generateRsaKeyPair(): { publicKey: string; privateKey: string } {
  // 2048-bit is the minimum most receivers accept; we go with it
  // rather than 1024 (deprecated) or 4096 (DNS TXT quoting headache).
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  // DKIM expects the SPKI-encoded public key, base64-encoded with no
  // PEM armor. We strip the header/footer + newlines.
  const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const b64 = pem
    .replace(/-----BEGIN PUBLIC KEY-----/, '')
    .replace(/-----END PUBLIC KEY-----/, '')
    .replace(/\s+/g, '');
  const pkcs8 = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  return { publicKey: b64, privateKey: pkcs8 };
}

function shortHash(input: string): string {
  return crypto.createHash('sha256').update(input).digest('hex').slice(0, 8);
}

function derive(r: { ok?: boolean; reason?: string; checkedAt?: string } | undefined): CheckStatus {
  if (!r || !r.checkedAt) return 'CHECKING';
  if (r.ok) return 'OK';
  if (r.reason?.toLowerCase().includes('not found')) return 'MISSING';
  return 'WRONG';
}

function chunkString(s: string, n: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < s.length; i += n) out.push(s.slice(i, i + n));
  return out.length > 0 ? out : [''];
}
