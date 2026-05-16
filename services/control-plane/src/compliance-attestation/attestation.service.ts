// Compliance attestation generator.
//
// Procurement teams routinely send a "please send your latest SOC 2 +
// DPA + sub-processor list + breach-notification policy" email. We
// hand it to them as a single zipped evidence pack instead of 8 PDFs
// over 3 emails. The pack is signed (HMAC of the manifest) so the
// recipient can verify they got the bundle we generated and not a
// truncated copy.
//
// Three pack flavors today; the catalog is in code so PR-review is
// the audit trail (same logic as the rest of our compliance shipping):
//
//   • SOC2_PACK    — SOC 2 Type II report request, control matrix,
//                    sub-processor list, latest chain-verification
//                    proof, security whitepaper.
//
//   • HIPAA_PACK   — BAA template, PHI handling diagram, breach
//                    notification policy, BAA roster of sub-processors.
//
//   • PROCUREMENT  — DPA + Master Services Agreement + Privacy +
//                    Security whitepaper. The general "send our docs"
//                    response.
//
// Each pack is a manifest + a list of source documents (URLs we
// already host). The actual ZIP assembly happens on a worker; this
// service is the orchestration + manifest-signing layer.

import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type PackKind = 'SOC2_PACK' | 'HIPAA_PACK' | 'PROCUREMENT';

interface PackTemplate {
  kind: PackKind;
  name: string;
  description: string;
  documents: { id: string; title: string; href: string }[];
  // Tenant-specific live attestations baked into the manifest.
  liveAttestations: ('chain-verification' | 'last-backup' | 'sub-processors' | 'tenant-residency')[];
}

const PACKS: PackTemplate[] = [
  {
    kind: 'SOC2_PACK',
    name: 'SOC 2 Type II evidence pack',
    description: 'Everything an enterprise procurement team needs for a SOC 2 review.',
    documents: [
      { id: 'soc2-report', title: 'SOC 2 Type II report (NDA-gated)', href: '/legal/soc2-request' },
      { id: 'control-matrix', title: 'Control matrix mapped to NIST 800-53', href: '/legal/soc2-controls.pdf' },
      { id: 'whitepaper', title: 'Security whitepaper', href: '/legal/security.pdf' },
      { id: 'dpa', title: 'Data Processing Addendum', href: '/legal/dpa.pdf' },
      { id: 'subprocessors', title: 'Sub-processor list (latest)', href: '/legal/subprocessors' },
    ],
    liveAttestations: ['chain-verification', 'last-backup', 'sub-processors', 'tenant-residency'],
  },
  {
    kind: 'HIPAA_PACK',
    name: 'HIPAA evidence pack',
    description: 'BAA + PHI handling materials for healthcare-tier customers.',
    documents: [
      { id: 'baa', title: 'Business Associate Agreement', href: '/legal/baa.pdf' },
      { id: 'phi-handling', title: 'PHI handling architecture diagram', href: '/legal/phi-handling.pdf' },
      { id: 'breach-policy', title: 'Breach notification policy (HHS-aligned)', href: '/legal/breach-policy.pdf' },
      { id: 'subprocessors', title: 'Sub-processor list with BAA coverage flag', href: '/legal/subprocessors' },
      { id: 'whitepaper', title: 'Security whitepaper', href: '/legal/security.pdf' },
    ],
    liveAttestations: ['chain-verification', 'last-backup', 'tenant-residency'],
  },
  {
    kind: 'PROCUREMENT',
    name: 'Procurement docs pack',
    description: 'Default "send our docs" bundle for an enterprise eval.',
    documents: [
      { id: 'msa', title: 'Master Services Agreement', href: '/legal/msa.pdf' },
      { id: 'dpa', title: 'Data Processing Addendum', href: '/legal/dpa.pdf' },
      { id: 'privacy', title: 'Privacy notice', href: '/legal/privacy' },
      { id: 'security', title: 'Security whitepaper', href: '/legal/security.pdf' },
      { id: 'subprocessors', title: 'Sub-processor list', href: '/legal/subprocessors' },
    ],
    liveAttestations: ['sub-processors'],
  },
];

export interface AttestationManifest {
  packKind: PackKind;
  generatedAt: string;
  tenant: { id: string; slug: string; name: string; region: string; complianceTiers: string[] };
  documents: { id: string; title: string; href: string }[];
  liveAttestations: Record<string, unknown>;
  manifestSha256: string;
  signature: string;            // HMAC of manifest under platform key
}

@Injectable()
export class AttestationService {
  constructor(private readonly prisma: PrismaService) {}

  // List packs available to a tenant, filtering HIPAA out for tenants
  // that aren't on that tier so the dashboard doesn't dangle a pack
  // they can't legitimately request.
  async availablePacks(tenantId: string): Promise<PackTemplate[]> {
    const rows = await this.prisma.$queryRawUnsafe<{ hipaa_enabled: boolean }[]>(
      `SELECT hipaa_enabled FROM tenants WHERE id = $1::uuid LIMIT 1`,
      tenantId,
    );
    if (!rows[0]) throw new NotFoundException('tenant not found');
    return PACKS.filter((p) => {
      if (p.kind === 'HIPAA_PACK' && !rows[0]!.hipaa_enabled) return false;
      return true;
    });
  }

  // Assemble the manifest. The worker turns the manifest + the
  // referenced documents into a signed ZIP and uploads to S3; that
  // path is identical to the tenant export pipeline.
  async generate(input: { tenantId: string; packKind: PackKind }): Promise<AttestationManifest> {
    const pack = PACKS.find((p) => p.kind === input.packKind);
    if (!pack) throw new BadRequestException(`unknown pack: ${input.packKind}`);

    type TenantRow = {
      id: string; slug: string; name: string; region: string;
      hipaa_enabled: boolean; pci_scope: boolean;
    };
    const tRows = await this.prisma.$queryRawUnsafe<TenantRow[]>(
      `SELECT id, slug, name, region, hipaa_enabled, pci_scope
       FROM tenants WHERE id = $1::uuid LIMIT 1`,
      input.tenantId,
    );
    const tenant = tRows[0];
    if (!tenant) throw new NotFoundException('tenant not found');
    if (input.packKind === 'HIPAA_PACK' && !tenant.hipaa_enabled) {
      throw new BadRequestException(
        'HIPAA_PACK is only available to tenants on the HIPAA tier',
      );
    }

    const complianceTiers = [
      ...(tenant.hipaa_enabled ? ['HIPAA'] : []),
      ...(tenant.pci_scope ? ['PCI'] : []),
    ];

    const liveAttestations = await this.collectLiveAttestations(tenant.id, pack);

    const manifest = {
      packKind: pack.kind,
      generatedAt: new Date().toISOString(),
      tenant: {
        id: tenant.id,
        slug: tenant.slug,
        name: tenant.name,
        region: tenant.region,
        complianceTiers,
      },
      documents: pack.documents,
      liveAttestations,
    };
    // Stable JSON form so the hash is reproducible client-side.
    const canonical = JSON.stringify(manifest);
    const manifestSha256 = crypto.createHash('sha256').update(canonical).digest('hex');
    const signature = crypto
      .createHmac('sha256', process.env.ATTESTATION_SIGNING_KEY ?? 'dev-attestation-key')
      .update(canonical)
      .digest('hex');

    return { ...manifest, manifestSha256, signature };
  }

  // Verify a manifest a recipient sends back ("you signed this — is
  // this what you signed?"). Useful when procurement teams compare
  // bundles across vendors.
  async verify(manifest: AttestationManifest): Promise<{ ok: boolean; reason?: string }> {
    const { manifestSha256, signature, ...body } = manifest;
    const canonical = JSON.stringify(body);
    const recomputedSha = crypto.createHash('sha256').update(canonical).digest('hex');
    if (recomputedSha !== manifestSha256) {
      return { ok: false, reason: 'manifestSha256 mismatch' };
    }
    const expectedSig = crypto
      .createHmac('sha256', process.env.ATTESTATION_SIGNING_KEY ?? 'dev-attestation-key')
      .update(canonical)
      .digest('hex');
    if (
      expectedSig.length !== signature.length ||
      !crypto.timingSafeEqual(Buffer.from(expectedSig), Buffer.from(signature))
    ) {
      return { ok: false, reason: 'signature mismatch' };
    }
    return { ok: true };
  }

  // ---------- Internals --------------------------------------------------

  private async collectLiveAttestations(
    tenantId: string,
    pack: PackTemplate,
  ): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    if (pack.liveAttestations.includes('chain-verification')) {
      type Row = { status: string; finished_at: Date | null; rows_checked: number };
      const rows = await this.prisma.$queryRawUnsafe<Row[]>(
        `SELECT status, finished_at, rows_checked
         FROM audit_chain_verifications
         WHERE tenant_id = $1::uuid AND status IN ('PASSED','BROKEN')
         ORDER BY finished_at DESC LIMIT 1`,
        tenantId,
      );
      out.chainVerification = rows[0]
        ? {
            status: rows[0].status,
            finishedAt: rows[0].finished_at?.toISOString() ?? null,
            rowsChecked: rows[0].rows_checked,
          }
        : null;
    }
    if (pack.liveAttestations.includes('last-backup')) {
      type Row = { finished_at: Date | null };
      const rows = await this.prisma.$queryRawUnsafe<Row[]>(
        `SELECT finished_at FROM backup_drills
         WHERE status = 'PASSED'
         ORDER BY finished_at DESC LIMIT 1`,
      ).catch(() => [] as Row[]);
      out.lastBackup = rows[0]?.finished_at?.toISOString() ?? null;
    }
    if (pack.liveAttestations.includes('tenant-residency')) {
      type Row = { region: string; data_residency: string };
      const rows = await this.prisma.$queryRawUnsafe<Row[]>(
        `SELECT region, data_residency FROM tenants WHERE id = $1::uuid LIMIT 1`,
        tenantId,
      );
      out.tenantResidency = rows[0] ?? null;
    }
    if (pack.liveAttestations.includes('sub-processors')) {
      // We hand the (static) sub-processor list as part of the manifest
      // so the recipient gets the live snapshot — even if we publish a
      // newer one tomorrow, this manifest's signed copy stays a true
      // record of "what we represented on date X".
      out.subProcessorsRevision = '2026-04-15';
    }
    return out;
  }
}
