// Number Management — 10DLC brand + campaign registration, plus number
// lifecycle (search, purchase, port, suspend).
//
// 10DLC compliance is the chokepoint for US A2P SMS. The flow is:
//
//   1. Register a *brand* with TCR (The Campaign Registry).
//   2. Register one or more *campaigns* with sample messages and opt-in proof.
//   3. Assign campaign(s) to phone numbers.
//
// All TCR submissions are stored in the tenant's `metadata_json` blob so
// dispatchers and the dashboard see the same state without an extra table.
// The actual TCR API calls are delegated to a background worker.

import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

type Status = 'PENDING' | 'SUBMITTED' | 'APPROVED' | 'REJECTED' | 'SUSPENDED';

export interface BrandRegistration {
  brandId: string;
  legalName: string;
  ein: string;
  website: string;
  vertical: string;
  contactEmail: string;
  contactPhone: string;
  status: Status;
  rejectionReason: string | null;
  submittedAt: string | null;
}

export interface CampaignRegistration {
  campaignId: string;
  brandId: string;
  useCase:
    | 'MARKETING' | 'ACCOUNT_NOTIFICATION' | 'TWO_FACTOR_AUTH'
    | 'CUSTOMER_CARE' | 'DELIVERY_NOTIFICATION' | 'POLLING_VOTING' | 'PUBLIC_SERVICE';
  description: string;
  sampleMessages: string[];
  optInWorkflow: string;
  helpMessage: string;
  optOutKeywords: string[];
  status: Status;
  rejectionReason: string | null;
  submittedAt: string | null;
}

export interface NumberRecord {
  id: string;
  address: string;
  countryCode: string | null;
  displayName: string;
  status: string;
  capabilities: string[];
  brandId: string | null;
  campaignId: string | null;
}

interface TenantMetaRow {
  metadata_json: unknown;
}

interface SenderRow {
  id: string;
  address: string;
  country_code: string | null;
  display_name: string;
  status: string;
  capabilities: string[];
  config_json: unknown;
}

@Injectable()
export class NumbersService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Brand --------------------------------------------------------

  async registerBrand(
    tenantId: string,
    _projectId: string,
    input: Omit<BrandRegistration, 'brandId' | 'status' | 'rejectionReason' | 'submittedAt'>,
  ): Promise<BrandRegistration> {
    const brandId = `BRAND_${crypto.randomBytes(8).toString('hex').toUpperCase()}`;
    const [tenantRow] = await this.prisma.$queryRawUnsafe<TenantMetaRow[]>(
      `SELECT metadata_json FROM tenants WHERE id = $1 AND deleted_at IS NULL`,
      tenantId,
    );
    if (!tenantRow) throw new NotFoundException('tenant not found');

    const meta = (tenantRow.metadata_json ?? {}) as Record<string, unknown>;
    const tcr = (meta.tcr ?? {}) as Record<string, unknown>;
    const brands = ((tcr.brands ?? {}) as Record<string, BrandRegistration>);

    const next: BrandRegistration = {
      brandId,
      ...input,
      status: 'SUBMITTED',
      rejectionReason: null,
      submittedAt: new Date().toISOString(),
    };
    brands[brandId] = next;

    await this.prisma.$executeRawUnsafe(
      `UPDATE tenants SET metadata_json = $2::jsonb, updated_at = now() WHERE id = $1`,
      tenantId,
      JSON.stringify({ ...meta, tcr: { ...tcr, brands } }),
    );
    return next;
  }

  async listBrands(tenantId: string): Promise<BrandRegistration[]> {
    const [row] = await this.prisma.$queryRawUnsafe<TenantMetaRow[]>(
      `SELECT metadata_json FROM tenants WHERE id = $1 AND deleted_at IS NULL`,
      tenantId,
    );
    if (!row) return [];
    const meta = (row.metadata_json ?? {}) as Record<string, unknown>;
    const tcr = (meta.tcr ?? {}) as Record<string, unknown>;
    const brands = (tcr.brands ?? {}) as Record<string, BrandRegistration>;
    return Object.values(brands).sort((a, b) =>
      (b.submittedAt ?? '').localeCompare(a.submittedAt ?? ''),
    );
  }

  // ---------- Campaign -----------------------------------------------------

  async registerCampaign(
    tenantId: string,
    _projectId: string,
    input: Omit<CampaignRegistration, 'campaignId' | 'status' | 'rejectionReason' | 'submittedAt'>,
  ): Promise<CampaignRegistration> {
    if (!input.sampleMessages?.length) {
      throw new BadRequestException('TCR requires at least one sample message');
    }
    const [row] = await this.prisma.$queryRawUnsafe<TenantMetaRow[]>(
      `SELECT metadata_json FROM tenants WHERE id = $1 AND deleted_at IS NULL`,
      tenantId,
    );
    if (!row) throw new NotFoundException('tenant not found');

    const meta = (row.metadata_json ?? {}) as Record<string, unknown>;
    const tcr = (meta.tcr ?? {}) as Record<string, unknown>;
    const brands = (tcr.brands ?? {}) as Record<string, BrandRegistration>;

    if (!brands[input.brandId]) {
      throw new BadRequestException(`brand ${input.brandId} not found — register a brand first`);
    }
    const campaigns = ((tcr.campaigns ?? {}) as Record<string, CampaignRegistration>);
    const campaignId = `CMP_${crypto.randomBytes(8).toString('hex').toUpperCase()}`;
    const next: CampaignRegistration = {
      campaignId,
      brandId: input.brandId,
      useCase: input.useCase,
      description: input.description,
      sampleMessages: input.sampleMessages.slice(0, 5),
      optInWorkflow: input.optInWorkflow,
      helpMessage: input.helpMessage,
      optOutKeywords: input.optOutKeywords?.length
        ? input.optOutKeywords
        : ['STOP', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT'],
      status: 'SUBMITTED',
      rejectionReason: null,
      submittedAt: new Date().toISOString(),
    };
    campaigns[campaignId] = next;

    await this.prisma.$executeRawUnsafe(
      `UPDATE tenants SET metadata_json = $2::jsonb, updated_at = now() WHERE id = $1`,
      tenantId,
      JSON.stringify({ ...meta, tcr: { ...tcr, campaigns } }),
    );
    return next;
  }

  async listCampaigns(tenantId: string): Promise<CampaignRegistration[]> {
    const [row] = await this.prisma.$queryRawUnsafe<TenantMetaRow[]>(
      `SELECT metadata_json FROM tenants WHERE id = $1 AND deleted_at IS NULL`,
      tenantId,
    );
    if (!row) return [];
    const meta = (row.metadata_json ?? {}) as Record<string, unknown>;
    const tcr = (meta.tcr ?? {}) as Record<string, unknown>;
    const campaigns = (tcr.campaigns ?? {}) as Record<string, CampaignRegistration>;
    return Object.values(campaigns).sort((a, b) =>
      (b.submittedAt ?? '').localeCompare(a.submittedAt ?? ''),
    );
  }

  // ---------- Numbers ------------------------------------------------------

  async listNumbers(tenantId: string, projectId: string): Promise<NumberRecord[]> {
    const rows = await this.prisma.$queryRawUnsafe<SenderRow[]>(
      `SELECT id, address, country_code, display_name, status, capabilities, config_json
       FROM sender_identities
       WHERE tenant_id = $1 AND project_id = $2 AND kind::text LIKE 'SMS_%'
       ORDER BY created_at DESC`,
      tenantId,
      projectId,
    );
    return rows.map((s) => {
      const cfg = (s.config_json ?? {}) as Record<string, unknown>;
      return {
        id: s.id,
        address: s.address,
        countryCode: s.country_code,
        displayName: s.display_name,
        status: s.status,
        capabilities: s.capabilities,
        brandId: typeof cfg.tcrBrandId === 'string' ? cfg.tcrBrandId : null,
        campaignId: typeof cfg.tcrCampaignId === 'string' ? cfg.tcrCampaignId : null,
      };
    });
  }

  async assignCampaign(
    tenantId: string,
    projectId: string,
    senderId: string,
    campaignId: string,
  ): Promise<NumberRecord> {
    const campaigns = await this.listCampaigns(tenantId);
    const campaign = campaigns.find((c) => c.campaignId === campaignId);
    if (!campaign) throw new BadRequestException('campaign not found');
    if (campaign.status !== 'APPROVED' && campaign.status !== 'SUBMITTED') {
      throw new BadRequestException(`campaign is ${campaign.status}; not eligible for assignment`);
    }

    const [sender] = await this.prisma.$queryRawUnsafe<SenderRow[]>(
      `SELECT id, address, country_code, display_name, status, capabilities, config_json
       FROM sender_identities
       WHERE id = $1 AND tenant_id = $2 AND project_id = $3 AND kind::text LIKE 'SMS_%'`,
      senderId, tenantId, projectId,
    );
    if (!sender) throw new NotFoundException('number not found');

    const cfg = (sender.config_json ?? {}) as Record<string, unknown>;
    const newCfg = {
      ...cfg,
      tcrBrandId: campaign.brandId,
      tcrCampaignId: campaignId,
      tcrAssignedAt: new Date().toISOString(),
    };

    const [updated] = await this.prisma.$queryRawUnsafe<SenderRow[]>(
      `UPDATE sender_identities
       SET config_json = $2::jsonb, updated_at = now()
       WHERE id = $1
       RETURNING id, address, country_code, display_name, status, capabilities, config_json`,
      senderId,
      JSON.stringify(newCfg),
    );

    const updCfg = (updated.config_json ?? {}) as Record<string, unknown>;
    return {
      id: updated.id,
      address: updated.address,
      countryCode: updated.country_code,
      displayName: updated.display_name,
      status: updated.status,
      capabilities: updated.capabilities,
      brandId: typeof updCfg.tcrBrandId === 'string' ? updCfg.tcrBrandId : null,
      campaignId: typeof updCfg.tcrCampaignId === 'string' ? updCfg.tcrCampaignId : null,
    };
  }
}
