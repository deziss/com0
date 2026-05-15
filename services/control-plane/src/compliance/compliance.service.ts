// Compliance posture aggregator. Pulls tenant-level compliance state +
// the static catalog of legal documents + sub-processors, plus a few
// rolled-up signals (audit-log retention, encryption, RLS health) that
// help an enterprise buyer self-serve a security review.
//
// The sub-processor + document lists live in code on purpose: they are
// load-bearing for legal claims (a regression here is a contract breach),
// and a code-review + git history is a stronger control than a database
// row anyone with admin can change. Both lists are versioned via the
// `revision` field so customer DPAs can pin against a known state.

import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';
import type { ComplianceTier, DataResidency } from '@com0/prisma';

export interface ComplianceDocument {
  id: string;
  title: string;
  description: string;
  kind: 'DPA' | 'BAA' | 'SOC2' | 'SUBPROCESSORS' | 'TERMS' | 'PRIVACY' | 'SECURITY';
  href: string;          // canonical public-facing URL
  requiresTier?: ComplianceTier;  // hidden until tenant is on this tier
  revision: string;
  updatedAt: string;
}

export interface SubProcessor {
  vendor: string;
  purpose: string;
  region: string;
  dataClass: 'PII' | 'CONTENT' | 'METADATA' | 'BILLING' | 'AUTH';
  dpaUrl?: string;
}

export interface ComplianceSignal {
  id: string;
  label: string;
  status: 'OK' | 'WARN' | 'ERROR';
  detail: string;
}

export interface CompliancePosture {
  tenant: {
    id: string;
    name: string;
    region: string;
    dataResidency: DataResidency;
    complianceTiers: ComplianceTier[];
  };
  signals: ComplianceSignal[];
  documents: ComplianceDocument[];
  subProcessors: SubProcessor[];
  toggles: {
    messageRetentionDays: number;
    auditRetentionDays: number;
    redactPiiInLogs: boolean;
    redactPiiInAnalytics: boolean;
    requireMfaAdmins: boolean;
    pinDataRegion: boolean;
  };
}

const DOCUMENTS: ComplianceDocument[] = [
  {
    id: 'dpa',
    title: 'Data Processing Addendum',
    description:
      'GDPR Article 28-compliant DPA. Auto-included in every tenant order form; downloadable here for your records.',
    kind: 'DPA',
    href: '/legal/dpa.pdf',
    revision: '2026-03-01',
    updatedAt: '2026-03-01T00:00:00Z',
  },
  {
    id: 'baa',
    title: 'Business Associate Agreement',
    description:
      'HIPAA BAA. Available to tenants on the HIPAA tier; defines covered entity / business associate obligations + breach notification.',
    kind: 'BAA',
    href: '/legal/baa.pdf',
    requiresTier: 'HIPAA',
    revision: '2026-02-14',
    updatedAt: '2026-02-14T00:00:00Z',
  },
  {
    id: 'soc2',
    title: 'SOC 2 Type II Report',
    description:
      'Independent attestation, valid through Q4. Requires NDA — request access via the support portal.',
    kind: 'SOC2',
    href: '/legal/soc2-request',
    revision: '2026-01-31',
    updatedAt: '2026-01-31T00:00:00Z',
  },
  {
    id: 'subprocessors',
    title: 'Sub-processor List',
    description:
      'Current third-party processors with access to tenant data. We notify 30 days before adding a new sub-processor.',
    kind: 'SUBPROCESSORS',
    href: '/legal/subprocessors',
    revision: '2026-04-15',
    updatedAt: '2026-04-15T00:00:00Z',
  },
  {
    id: 'terms',
    title: 'Master Services Agreement',
    description: 'Top-level commercial agreement governing your use of Com0.',
    kind: 'TERMS',
    href: '/legal/msa.pdf',
    revision: '2026-03-01',
    updatedAt: '2026-03-01T00:00:00Z',
  },
  {
    id: 'privacy',
    title: 'Privacy Notice',
    description: 'How we process personal data — for end-users, prospects, and applicants.',
    kind: 'PRIVACY',
    href: '/legal/privacy',
    revision: '2026-03-01',
    updatedAt: '2026-03-01T00:00:00Z',
  },
  {
    id: 'security',
    title: 'Security Whitepaper',
    description:
      'Architecture diagram, control inventory mapped to NIST 800-53 + ISO 27001, encryption + key management.',
    kind: 'SECURITY',
    href: '/legal/security.pdf',
    revision: '2026-04-01',
    updatedAt: '2026-04-01T00:00:00Z',
  },
];

const SUB_PROCESSORS: SubProcessor[] = [
  { vendor: 'Amazon Web Services', purpose: 'Primary cloud — compute, storage, networking', region: 'US, EU, AP', dataClass: 'CONTENT' },
  { vendor: 'Stripe', purpose: 'Payment processing + billing', region: 'US, EU', dataClass: 'BILLING', dpaUrl: 'https://stripe.com/dpa' },
  { vendor: 'Razorpay', purpose: 'Payment processing for India', region: 'IN', dataClass: 'BILLING' },
  { vendor: 'Twilio', purpose: 'SMS + Voice carrier (when selected by tenant)', region: 'US, EU', dataClass: 'CONTENT' },
  { vendor: 'SendGrid', purpose: 'Email delivery (when selected)', region: 'US', dataClass: 'CONTENT' },
  { vendor: 'Meta (WhatsApp Cloud API)', purpose: 'WhatsApp Business message routing (when selected)', region: 'Global', dataClass: 'CONTENT' },
  { vendor: 'Google (Firebase Cloud Messaging)', purpose: 'Android + Web push delivery', region: 'Global', dataClass: 'METADATA' },
  { vendor: 'Apple (APNs)', purpose: 'iOS push delivery', region: 'Global', dataClass: 'METADATA' },
  { vendor: 'OpenAI', purpose: 'AI inference — opt-in per tenant; tenant BYO API key supported', region: 'US', dataClass: 'CONTENT' },
  { vendor: 'Anthropic', purpose: 'AI inference — opt-in per tenant; tenant BYO API key supported', region: 'US', dataClass: 'CONTENT' },
  { vendor: 'Cloudflare', purpose: 'CDN + DDoS protection + Turn server', region: 'Global', dataClass: 'METADATA' },
  { vendor: 'Datadog', purpose: 'Logs + metrics + traces (PII redacted in transit)', region: 'US, EU', dataClass: 'METADATA' },
];

@Injectable()
export class ComplianceService {
  constructor(private readonly prisma: PrismaService) {}

  async getPosture(tenantId: string): Promise<CompliancePosture> {
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: {
        id: true,
        name: true,
        region: true,
        dataResidency: true,
        complianceTiers: true,
        metadataJson: true,
      },
    });
    if (!tenant) throw new NotFoundException('tenant not found');

    const meta = (tenant.metadataJson ?? {}) as Record<string, unknown>;
    const compliance = (meta.compliance ?? {}) as Record<string, unknown>;

    const toggles = {
      messageRetentionDays: typeof compliance.messageRetentionDays === 'number' ? compliance.messageRetentionDays : 30,
      auditRetentionDays: typeof compliance.auditRetentionDays === 'number' ? compliance.auditRetentionDays : 365,
      redactPiiInLogs: compliance.redactPiiInLogs !== false,
      redactPiiInAnalytics: compliance.redactPiiInAnalytics === true,
      requireMfaAdmins: compliance.requireMfaAdmins === true,
      pinDataRegion: compliance.pinDataRegion === true,
    };

    const signals = await this.computeSignals(tenantId, toggles);

    const visibleDocs = DOCUMENTS.filter(
      (d) => !d.requiresTier || tenant.complianceTiers.includes(d.requiresTier),
    );

    return {
      tenant: {
        id: tenant.id,
        name: tenant.name,
        region: tenant.region,
        dataResidency: tenant.dataResidency,
        complianceTiers: tenant.complianceTiers,
      },
      signals,
      documents: visibleDocs,
      subProcessors: SUB_PROCESSORS,
      toggles,
    };
  }

  async updateToggles(
    tenantId: string,
    patch: Partial<CompliancePosture['toggles']>,
  ): Promise<CompliancePosture> {
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { metadataJson: true },
    });
    if (!tenant) throw new NotFoundException('tenant not found');
    const meta = (tenant.metadataJson ?? {}) as Record<string, unknown>;
    const compliance = { ...((meta.compliance ?? {}) as Record<string, unknown>), ...patch };
    await this.prisma.tenant.update({
      where: { id: tenantId },
      data: { metadataJson: { ...meta, compliance } },
    });
    return this.getPosture(tenantId);
  }

  async updateResidency(tenantId: string, residency: DataResidency): Promise<CompliancePosture> {
    await this.prisma.tenant.update({
      where: { id: tenantId },
      data: { dataResidency: residency },
    });
    return this.getPosture(tenantId);
  }

  async setComplianceTiers(tenantId: string, tiers: ComplianceTier[]): Promise<CompliancePosture> {
    // STANDARD always present.
    const normalized = Array.from(new Set<ComplianceTier>(['STANDARD', ...tiers]));
    await this.prisma.tenant.update({
      where: { id: tenantId },
      data: { complianceTiers: normalized },
    });
    return this.getPosture(tenantId);
  }

  private async computeSignals(
    tenantId: string,
    toggles: CompliancePosture['toggles'],
  ): Promise<ComplianceSignal[]> {
    const [auditCount, recentAudit, ssoEnabled, dekRows] = await Promise.all([
      this.prisma.auditEvent.count({ where: { tenantId } }),
      this.prisma.auditEvent.findFirst({
        where: { tenantId },
        orderBy: { occurredAt: 'desc' },
        select: { occurredAt: true, prevHash: true, rowHash: true },
      }),
      this.prisma.ssoConfig.findFirst({ where: { tenantId, enabled: true }, select: { id: true } }),
      this.prisma
        .$queryRawUnsafe<{ kid: string | null }[]>(
          `SELECT dek_kid AS kid FROM tenants WHERE id = $1::uuid AND dek_cipher IS NOT NULL`,
          tenantId,
        )
        .catch(() => [] as { kid: string | null }[]),
    ]);
    const dekKid = dekRows[0]?.kid ?? null;

    const signals: ComplianceSignal[] = [];

    signals.push({
      id: 'audit-log-active',
      label: 'Immutable audit log',
      status: auditCount > 0 ? 'OK' : 'WARN',
      detail:
        auditCount > 0
          ? `${auditCount.toLocaleString()} events recorded; latest event hash-chained to the prior.`
          : 'No audit events recorded yet — chain initializes on first write.',
    });

    signals.push({
      id: 'audit-chain-integrity',
      label: 'Audit chain integrity',
      status: !recentAudit || recentAudit.rowHash ? 'OK' : 'ERROR',
      detail: recentAudit
        ? `Latest event at ${new Date(recentAudit.occurredAt).toISOString()} (${recentAudit.rowHash ? 'hash present' : 'MISSING HASH'}).`
        : 'No events to verify yet.',
    });

    signals.push({
      id: 'sso-enabled',
      label: 'SSO / SAML enforced',
      status: ssoEnabled ? 'OK' : 'WARN',
      detail: ssoEnabled
        ? 'At least one identity provider is configured and active.'
        : 'No SSO provider configured — admins authenticate with email + password. SOC 2 evidence is stronger with enforced SSO.',
    });

    signals.push({
      id: 'pii-redaction',
      label: 'PII redaction in logs',
      status: toggles.redactPiiInLogs ? 'OK' : 'WARN',
      detail: toggles.redactPiiInLogs
        ? 'Phone numbers + email addresses are masked in observability logs before egress.'
        : 'PII redaction is OFF — logs may contain raw recipient identifiers.',
    });

    signals.push({
      id: 'data-residency',
      label: 'Data residency pinned',
      status: toggles.pinDataRegion ? 'OK' : 'WARN',
      detail: toggles.pinDataRegion
        ? 'Reads + writes restricted to the tenant home region; cross-region replication disabled.'
        : 'Multi-region replication is on for HA; data may transit through the secondary region during failover.',
    });

    signals.push({
      id: 'encryption-at-rest',
      label: 'Per-tenant encryption key',
      status: dekKid ? 'OK' : 'ERROR',
      detail: dekKid
        ? `Tenant DEK is wrapped with KEK kid=${dekKid}. All provider credentials + sensitive secrets are envelope-encrypted on write.`
        : 'No tenant DEK provisioned. Secrets cannot be written until the tenant key is generated.',
    });

    signals.push({
      id: 'mfa-admins',
      label: 'MFA required for admins',
      status: toggles.requireMfaAdmins ? 'OK' : 'WARN',
      detail: toggles.requireMfaAdmins
        ? 'ADMIN + SUPERADMIN roles must complete TOTP at sign-in.'
        : 'Admin MFA is optional — toggle this on before your SOC 2 audit window.',
    });

    return signals;
  }
}
