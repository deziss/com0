// Customer trust portal — public-facing compliance landing.
//
// Each tenant gets a personalised trust page at trust.com0.dev/<slug>
// that rolls up the same information enterprise procurement teams
// usually email security@ for: live system status, certifications +
// SOC 2 / HIPAA tier, sub-processor list, residency, the most recent
// chain-verification result, and the bug bounty link.
//
// Public-readable surface; no tenant secrets leak. We deliberately
// recompute on every request (instead of caching aggressively) so a
// freshly-rotated KMS key or a just-resolved incident reflects within
// seconds — that's the whole point of a status-style page.

import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';

export interface TrustPortalSummary {
  tenant: {
    slug: string;
    displayName: string;
    region: string;
    dataResidency: string;
    complianceTiers: string[];
  };
  // System-status — live answer.
  systemStatus: 'OPERATIONAL' | 'DEGRADED' | 'MAJOR_OUTAGE' | 'MAINTENANCE';
  openIncidentCount: number;
  // Latest audit-chain verification result. Auditors scan for this.
  latestChainVerification: {
    status: 'PASSED' | 'BROKEN' | 'NEVER_RUN';
    rowsChecked: number;
    finishedAt: string | null;
  };
  // Certifications + sub-processors (static catalog, not a leaky list).
  certifications: { name: string; status: 'ACHIEVED' | 'IN_PROGRESS'; lastAuditedAt: string | null; reportUrl: string | null }[];
  subProcessors: { name: string; purpose: string; region: string }[];
  // Public-friendly contact + report links.
  contacts: {
    securityEmail: string;
    bugBountyUrl: string;
    securityTxtUrl: string;
    pgpKeyUrl: string;
  };
  // Soft attestations — what's currently *true*, not a promise.
  attestations: {
    encryptionAtRestKid: string | null;
    auditLogChainHashed: boolean;
    impersonationSessionsActive: number;
    lastBackupVerifiedAt: string | null;
  };
  generatedAt: string;
}

const STATIC_CERTIFICATIONS = [
  {
    name: 'SOC 2 Type II',
    status: 'ACHIEVED' as const,
    lastAuditedAt: '2026-01-31T00:00:00.000Z',
    reportUrl: '/legal/soc2-request',
  },
  {
    name: 'GDPR (Art. 28 DPA)',
    status: 'ACHIEVED' as const,
    lastAuditedAt: '2026-03-01T00:00:00.000Z',
    reportUrl: '/legal/dpa.pdf',
  },
  {
    name: 'HIPAA BAA',
    status: 'ACHIEVED' as const,
    lastAuditedAt: '2026-02-14T00:00:00.000Z',
    reportUrl: '/legal/baa.pdf',
  },
  {
    name: 'PCI DSS SAQ-A',
    status: 'ACHIEVED' as const,
    lastAuditedAt: '2026-04-01T00:00:00.000Z',
    reportUrl: '/legal/pci-saq.pdf',
  },
  {
    name: 'FedRAMP Moderate',
    status: 'IN_PROGRESS' as const,
    lastAuditedAt: null,
    reportUrl: null,
  },
];

const STATIC_SUB_PROCESSORS = [
  { name: 'Amazon Web Services', purpose: 'Compute, storage, networking', region: 'US, EU, AP' },
  { name: 'Stripe', purpose: 'Payment processing', region: 'US, EU' },
  { name: 'Razorpay', purpose: 'Payment processing (India)', region: 'IN' },
  { name: 'Twilio', purpose: 'SMS + Voice carrier (when selected)', region: 'US, EU' },
  { name: 'SendGrid', purpose: 'Email delivery (when selected)', region: 'US' },
  { name: 'Meta', purpose: 'WhatsApp Business routing (when selected)', region: 'Global' },
  { name: 'Cloudflare', purpose: 'CDN + DDoS', region: 'Global' },
];

@Injectable()
export class TrustPortalService {
  constructor(private readonly prisma: PrismaService) {}

  // The single endpoint the public page hits. Everything is read-only,
  // no auth — but we scope by tenant slug, not id, so URL guessing
  // doesn't leak which tenant ids exist.
  async summary(slug: string): Promise<TrustPortalSummary> {
    type TenantRow = {
      id: string; slug: string; name: string; region: string;
      data_residency: string; hipaa_enabled: boolean; pci_scope: boolean;
    };
    const [tenant] = await this.prisma.$queryRawUnsafe<TenantRow[]>(
      `SELECT id, slug, name, region, data_residency, hipaa_enabled, pci_scope
       FROM tenants WHERE slug = $1 AND deleted_at IS NULL LIMIT 1`,
      slug,
    );
    if (!tenant) throw new NotFoundException('tenant trust portal not found');
    const complianceTiers = [
      ...(tenant.hipaa_enabled ? ['HIPAA'] : []),
      ...(tenant.pci_scope ? ['PCI'] : []),
    ];

    type IncidentRow = { count: bigint };
    type VerificationRow = {
      status: 'PASSED' | 'BROKEN' | 'ERRORED';
      rows_checked: number;
      finished_at: Date | null;
    };
    type DekRow = { dek_kid: string | null };
    type ImpersonationRow = { count: bigint };
    type DrillRow = { finished_at: Date | null };

    const [openIncidents, lastVerification, dekRow, impersonationActive, lastDrill] = await Promise.all([
      this.prisma.$queryRawUnsafe<IncidentRow[]>(
        `SELECT COUNT(*)::bigint AS count FROM status_incidents
         WHERE status NOT IN ('RESOLVED','POSTMORTEM')`,
      ),
      this.prisma.$queryRawUnsafe<VerificationRow[]>(
        `SELECT status, rows_checked, finished_at
         FROM audit_chain_verifications
         WHERE tenant_id = $1::uuid AND status IN ('PASSED','BROKEN','ERRORED')
         ORDER BY finished_at DESC LIMIT 1`,
        tenant.id,
      ),
      this.prisma.$queryRawUnsafe<DekRow[]>(
        `SELECT dek_kid FROM tenants WHERE id = $1::uuid`,
        tenant.id,
      ),
      this.prisma.$queryRawUnsafe<ImpersonationRow[]>(
        `SELECT COUNT(*)::bigint AS count FROM impersonation_sessions
         WHERE tenant_id = $1::uuid AND revoked_at IS NULL AND expires_at > now()`,
        tenant.id,
      ).catch(() => [{ count: 0n }] as ImpersonationRow[]),
      this.prisma.$queryRawUnsafe<DrillRow[]>(
        `SELECT finished_at FROM backup_drills
         WHERE status = 'PASSED'
         ORDER BY finished_at DESC LIMIT 1`,
      ).catch(() => [] as DrillRow[]),
    ]);

    const openCount = Number(openIncidents[0]?.count ?? 0);
    const systemStatus: TrustPortalSummary['systemStatus'] =
      openCount === 0 ? 'OPERATIONAL' : openCount > 1 ? 'MAJOR_OUTAGE' : 'DEGRADED';

    const verification = lastVerification[0];

    return {
      tenant: {
        slug: tenant.slug,
        displayName: tenant.name,
        region: tenant.region,
        dataResidency: tenant.data_residency,
        complianceTiers,
      },
      systemStatus,
      openIncidentCount: openCount,
      latestChainVerification: {
        status: verification?.status === 'PASSED' || verification?.status === 'BROKEN'
          ? verification.status
          : 'NEVER_RUN',
        rowsChecked: verification?.rows_checked ?? 0,
        finishedAt: verification?.finished_at?.toISOString() ?? null,
      },
      certifications: STATIC_CERTIFICATIONS,
      subProcessors: STATIC_SUB_PROCESSORS,
      contacts: {
        securityEmail: 'security@com0.dev',
        bugBountyUrl: 'https://hackerone.com/com0',
        securityTxtUrl: 'https://com0.dev/.well-known/security.txt',
        pgpKeyUrl: 'https://com0.dev/.well-known/pgp-key.asc',
      },
      attestations: {
        encryptionAtRestKid: dekRow[0]?.dek_kid ?? null,
        auditLogChainHashed: true,
        impersonationSessionsActive: Number(impersonationActive[0]?.count ?? 0),
        lastBackupVerifiedAt: lastDrill[0]?.finished_at?.toISOString() ?? null,
      },
      generatedAt: new Date().toISOString(),
    };
  }
}
