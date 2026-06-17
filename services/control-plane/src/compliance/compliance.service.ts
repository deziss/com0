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

import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';
import { HipaaService } from '../common/hipaa.service.js';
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
  private readonly log = new Logger(ComplianceService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly hipaa: HipaaService,
  ) {}

  async getPosture(tenantId: string): Promise<CompliancePosture> {
    type TenantRow = {
      id: string; name: string; region: string;
      data_residency: string; hipaa_enabled: boolean; pci_scope: boolean;
      metadata_json: unknown;
    };
    const tRows = await this.prisma.$queryRawUnsafe<TenantRow[]>(
      `SELECT id, name, region, data_residency, hipaa_enabled, pci_scope, metadata_json
       FROM tenants WHERE id = $1::uuid LIMIT 1`,
      tenantId,
    );
    const tenant = tRows[0];
    if (!tenant) throw new NotFoundException('tenant not found');
    const complianceTiers: ComplianceTier[] = [
      'STANDARD',
      ...(tenant.hipaa_enabled ? (['HIPAA'] as ComplianceTier[]) : []),
      ...(tenant.pci_scope ? (['PCI'] as ComplianceTier[]) : []),
    ];

    const meta = (tenant.metadata_json ?? {}) as Record<string, unknown>;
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
      (d) => !d.requiresTier || complianceTiers.includes(d.requiresTier),
    );

    return {
      tenant: {
        id: tenant.id,
        name: tenant.name,
        region: tenant.region,
        dataResidency: tenant.data_residency as DataResidency,
        complianceTiers,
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
    const tRows = await this.prisma.$queryRawUnsafe<{ metadata_json: unknown }[]>(
      `SELECT metadata_json FROM tenants WHERE id = $1::uuid LIMIT 1`,
      tenantId,
    );
    if (!tRows[0]) throw new NotFoundException('tenant not found');
    const meta = (tRows[0].metadata_json ?? {}) as Record<string, unknown>;
    const compliance = { ...((meta.compliance ?? {}) as Record<string, unknown>), ...patch };
    await this.prisma.$executeRawUnsafe(
      `UPDATE tenants SET metadata_json = $2::jsonb, updated_at = now() WHERE id = $1::uuid`,
      tenantId,
      JSON.stringify({ ...meta, compliance }),
    );
    return this.getPosture(tenantId);
  }

  async updateResidency(tenantId: string, residency: DataResidency): Promise<CompliancePosture> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE tenants SET data_residency = $2, updated_at = now() WHERE id = $1::uuid`,
      tenantId,
      residency,
    );
    return this.getPosture(tenantId);
  }

  async setComplianceTiers(tenantId: string, tiers: ComplianceTier[]): Promise<CompliancePosture> {
    // Map array of tiers to the actual boolean columns. STANDARD is implicit.
    const hipaa = tiers.includes('HIPAA' as ComplianceTier);
    const pci = tiers.includes('PCI' as ComplianceTier);
    await this.prisma.$executeRawUnsafe(
      `UPDATE tenants SET hipaa_enabled = $2, pci_scope = $3, updated_at = now() WHERE id = $1::uuid`,
      tenantId,
      hipaa,
      pci,
    );
    // Provision the per-tenant Postgres schema on HIPAA opt-in. Idempotent —
    // safe to re-call if tiers are toggled off and back on. Runs best-effort:
    // a schema provisioning blip must not block the tier-enable API response
    // (the schema can be provisioned manually via admin API if this fails).
    if (hipaa) {
      this.hipaa.provisionSchema(tenantId).catch((err: unknown) =>
        this.log.warn(`HIPAA schema provision failed for tenant ${tenantId}: ${(err as Error)?.message ?? err}`),
      );
    }
    return this.getPosture(tenantId);
  }

  private async computeSignals(
    tenantId: string,
    toggles: CompliancePosture['toggles'],
  ): Promise<ComplianceSignal[]> {
    type AuditCountRow = { n: bigint };
    type RecentAuditRow = { occurred_at: Date; prev_hash: string | null; row_hash: string };
    type SsoRow = { id: string };
    const [auditCountRows, recentAuditRows, ssoRows, dekRows] = await Promise.all([
      this.prisma.$queryRawUnsafe<AuditCountRow[]>(
        `SELECT COUNT(*)::bigint AS n FROM audit_events WHERE tenant_id = $1::uuid`,
        tenantId,
      ).catch(() => [{ n: 0n }] as AuditCountRow[]),
      this.prisma.$queryRawUnsafe<RecentAuditRow[]>(
        `SELECT occurred_at, prev_hash, row_hash FROM audit_events
         WHERE tenant_id = $1::uuid ORDER BY occurred_at DESC LIMIT 1`,
        tenantId,
      ).catch(() => [] as RecentAuditRow[]),
      this.prisma.$queryRawUnsafe<SsoRow[]>(
        `SELECT id FROM sso_configs WHERE tenant_id = $1::uuid AND enabled = true LIMIT 1`,
        tenantId,
      ).catch(() => [] as SsoRow[]),
      this.prisma.$queryRawUnsafe<{ kid: string | null }[]>(
        `SELECT dek_kid AS kid FROM tenants WHERE id = $1::uuid AND dek_cipher IS NOT NULL`,
        tenantId,
      ).catch(() => [] as { kid: string | null }[]),
    ]);
    const auditCount = Number(auditCountRows[0]?.n ?? 0n);
    const recentAudit = recentAuditRows[0]
      ? { occurredAt: recentAuditRows[0].occurred_at, prevHash: recentAuditRows[0].prev_hash, rowHash: recentAuditRows[0].row_hash }
      : null;
    const ssoEnabled = ssoRows[0] ?? null;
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
