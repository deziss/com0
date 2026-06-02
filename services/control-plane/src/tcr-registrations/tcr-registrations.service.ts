// 10DLC TCR (The Campaign Registry) brand + campaign registration.
//
// Why a separate domain: 10DLC compliance failures are a real money
// problem — unregistered traffic gets filtered, charged a penalty fee, or
// blocked outright. We can't let the SMS dispatcher fire for a campaign
// that's not approved on the destination carrier, so the dispatcher will
// join against `tcr_campaign_numbers` and check `tcr_campaigns.status` +
// `dca_status_json` on every send to a US destination.
//
// What this service does NOT do: actually submit to TCR. The TCR
// submission lives in a background worker (it has retry semantics, needs
// the production TCR credentials, and is rate-limited per-aggregator). We
// store the row in PENDING, and the worker advances state by polling.
// `pollOnce()` is the test surface that lets us simulate the worker tick
// from CI; in prod the same code runs on a cron.

import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type BrandStatus = 'PENDING' | 'VETTED' | 'UNVERIFIED' | 'REJECTED' | 'SUSPENDED';
export type CampaignStatus = 'PENDING' | 'ACTIVE' | 'EXPIRED' | 'REJECTED' | 'SUSPENDED';
export type EntityType =
  | 'PUBLIC_PROFIT'
  | 'PRIVATE_PROFIT'
  | 'NON_PROFIT'
  | 'GOVERNMENT'
  | 'SOLE_PROP';

export interface TcrBrand {
  id: string;
  tenantId: string;
  projectId: string | null;
  tcrBrandId: string | null;
  legalName: string;
  brandName: string;
  entityType: EntityType;
  ein: string | null;
  country: string;
  vertical: string | null;
  website: string | null;
  contactEmail: string;
  contactPhone: string | null;
  status: BrandStatus;
  vettingClass: string;
  vettingScore: number | null;
  rejectionReason: string | null;
  submittedAt: string | null;
  vettedAt: string | null;
  lastPolledAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TcrCampaign {
  id: string;
  tenantId: string;
  projectId: string | null;
  brandId: string;
  tcrCampaignId: string | null;
  useCase: string;
  subUseCases: string[];
  description: string;
  sampleMessages: string[];
  optInMessage: string | null;
  optInKeywords: string[];
  optOutMessage: string | null;
  optOutKeywords: string[];
  helpMessage: string | null;
  helpKeywords: string[];
  embeddedLink: boolean;
  embeddedPhone: boolean;
  affiliateMarketing: boolean;
  ageGated: boolean;
  status: CampaignStatus;
  dcaStatus: Record<string, unknown>;
  throughputTier: string | null;
  rejectionReason: string | null;
  submittedAt: string | null;
  activatedAt: string | null;
  expiresAt: string | null;
  lastPolledAt: string | null;
  createdAt: string;
  updatedAt: string;
}

@Injectable()
export class TcrRegistrationsService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Brands ------------------------------------------------------

  async listBrands(tenantId: string): Promise<TcrBrand[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawBrand[]>(
      `SELECT * FROM tcr_brands WHERE tenant_id = $1::uuid ORDER BY created_at DESC`,
      tenantId,
    );
    return rows.map(toBrand);
  }

  async getBrand(tenantId: string, id: string): Promise<TcrBrand> {
    const rows = await this.prisma.$queryRawUnsafe<RawBrand[]>(
      `SELECT * FROM tcr_brands WHERE tenant_id = $1::uuid AND id = $2::uuid`,
      tenantId, id,
    );
    if (!rows.length) throw new NotFoundException(`brand ${id} not found`);
    return toBrand(rows[0]);
  }

  async createBrand(tenantId: string, input: {
    projectId?: string;
    legalName: string;
    brandName: string;
    entityType: EntityType;
    ein?: string;
    country?: string;
    vertical?: string;
    website?: string;
    contactEmail: string;
    contactPhone?: string;
  }): Promise<TcrBrand> {
    if (input.entityType !== 'SOLE_PROP' && !input.ein) {
      throw new BadRequestException('EIN is required for non-sole-proprietor brands');
    }
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO tcr_brands
        (id, tenant_id, project_id, legal_name, brand_name, entity_type, ein,
         country, vertical, website, contact_email, contact_phone)
       VALUES ($1::uuid,$2::uuid,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      id, tenantId, input.projectId ?? null,
      input.legalName, input.brandName, input.entityType,
      input.ein ?? null, input.country ?? 'US',
      input.vertical ?? null, input.website ?? null,
      input.contactEmail, input.contactPhone ?? null,
    );
    return this.getBrand(tenantId, id);
  }

  async submitBrand(tenantId: string, id: string): Promise<TcrBrand> {
    const brand = await this.getBrand(tenantId, id);
    if (brand.status !== 'PENDING' && brand.status !== 'REJECTED') {
      throw new BadRequestException(
        `brand ${id} already submitted (status=${brand.status})`,
      );
    }
    await this.prisma.$executeRawUnsafe(
      `UPDATE tcr_brands
       SET status = 'PENDING', submitted_at = COALESCE(submitted_at, now()),
           rejection_reason = NULL, updated_at = now()
       WHERE id = $1::uuid`,
      id,
    );
    return this.getBrand(tenantId, id);
  }

  async setBrandStatus(
    id: string,
    status: BrandStatus,
    extras: {
      tcrBrandId?: string;
      vettingScore?: number;
      vettingClass?: string;
      rejectionReason?: string;
    } = {},
  ): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE tcr_brands SET
         status = $2,
         last_polled_at = now(),
         updated_at = now(),
         tcr_brand_id = CASE WHEN $3::boolean THEN $4 ELSE tcr_brand_id END,
         vetting_score = CASE WHEN $5::boolean THEN $6::int ELSE vetting_score END,
         vetting_class = CASE WHEN $7::boolean THEN $8 ELSE vetting_class END,
         rejection_reason = CASE WHEN $9::boolean THEN $10 ELSE rejection_reason END,
         vetted_at = CASE WHEN $2 = 'VETTED' THEN COALESCE(vetted_at, now()) ELSE vetted_at END
       WHERE id = $1::uuid`,
       id, status,
       'tcrBrandId' in extras, extras.tcrBrandId ?? null,
       'vettingScore' in extras, extras.vettingScore ?? null,
       'vettingClass' in extras, extras.vettingClass ?? null,
       'rejectionReason' in extras, extras.rejectionReason ?? null
    );
  }

  // ---------- Campaigns ---------------------------------------------------

  async listCampaigns(tenantId: string, brandId?: string): Promise<TcrCampaign[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawCampaign[]>(
      `SELECT * FROM tcr_campaigns 
       WHERE tenant_id = $1::uuid 
         AND ($2::uuid IS NULL OR brand_id = $2::uuid) 
       ORDER BY created_at DESC`,
       tenantId, brandId ?? null
    );
    return rows.map(toCampaign);
  }

  async getCampaign(tenantId: string, id: string): Promise<TcrCampaign> {
    const rows = await this.prisma.$queryRawUnsafe<RawCampaign[]>(
      `SELECT * FROM tcr_campaigns WHERE tenant_id = $1::uuid AND id = $2::uuid`,
      tenantId, id,
    );
    if (!rows.length) throw new NotFoundException(`campaign ${id} not found`);
    return toCampaign(rows[0]);
  }

  async createCampaign(tenantId: string, input: {
    brandId: string;
    projectId?: string;
    useCase: string;
    subUseCases?: string[];
    description: string;
    sampleMessages: string[];
    optInMessage?: string;
    optInKeywords?: string[];
    embeddedLink?: boolean;
    embeddedPhone?: boolean;
    affiliateMarketing?: boolean;
    ageGated?: boolean;
  }): Promise<TcrCampaign> {
    // Validate brand is vetted before allowing campaign creation. TCR
    // requires this — an unvetted brand can't author campaigns.
    const brand = await this.getBrand(tenantId, input.brandId);
    if (brand.status !== 'VETTED') {
      throw new BadRequestException(
        `brand ${input.brandId} is ${brand.status}; must be VETTED to create campaigns`,
      );
    }
    if (input.sampleMessages.length < 2) {
      throw new BadRequestException('TCR requires at least 2 sample messages');
    }
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO tcr_campaigns
        (id, tenant_id, project_id, brand_id, use_case, sub_use_cases,
         description, sample_messages, opt_in_message, opt_in_keywords,
         embedded_link, embedded_phone, affiliate_marketing, age_gated)
       VALUES ($1::uuid,$2::uuid,$3,$4::uuid,$5,$6::text[],$7,$8::text[],$9,$10::text[],
               $11,$12,$13,$14)`,
      id, tenantId, input.projectId ?? null, input.brandId,
      input.useCase, input.subUseCases ?? [],
      input.description, input.sampleMessages,
      input.optInMessage ?? null, input.optInKeywords ?? [],
      input.embeddedLink ?? false, input.embeddedPhone ?? false,
      input.affiliateMarketing ?? false, input.ageGated ?? false,
    );
    return this.getCampaign(tenantId, id);
  }

  async submitCampaign(tenantId: string, id: string): Promise<TcrCampaign> {
    const campaign = await this.getCampaign(tenantId, id);
    if (campaign.status !== 'PENDING' && campaign.status !== 'REJECTED') {
      throw new BadRequestException(
        `campaign ${id} already submitted (status=${campaign.status})`,
      );
    }
    await this.prisma.$executeRawUnsafe(
      `UPDATE tcr_campaigns
       SET submitted_at = COALESCE(submitted_at, now()),
           status = 'PENDING', rejection_reason = NULL, updated_at = now()
       WHERE id = $1::uuid`,
      id,
    );
    return this.getCampaign(tenantId, id);
  }

  async setCampaignStatus(
    id: string,
    status: CampaignStatus,
    extras: {
      tcrCampaignId?: string;
      throughputTier?: string;
      dcaStatus?: Record<string, unknown>;
      rejectionReason?: string;
      expiresAt?: string;
    } = {},
  ): Promise<void> {
    const updates = [`status = '${status}'`, `last_polled_at = now()`, `updated_at = now()`];
    const params: unknown[] = [];
    if (extras.tcrCampaignId) {
      params.push(extras.tcrCampaignId);
      updates.push(`tcr_campaign_id = $${params.length + 1}`);
    }
    if (extras.throughputTier) {
      params.push(extras.throughputTier);
      updates.push(`throughput_tier = $${params.length + 1}`);
    }
    if (extras.dcaStatus) {
      params.push(JSON.stringify(extras.dcaStatus));
      updates.push(`dca_status_json = $${params.length + 1}::jsonb`);
    }
    if (extras.rejectionReason !== undefined) {
      params.push(extras.rejectionReason);
      updates.push(`rejection_reason = $${params.length + 1}`);
    }
    if (extras.expiresAt) {
      params.push(new Date(extras.expiresAt));
      updates.push(`expires_at = $${params.length + 1}`);
    }
    if (status === 'ACTIVE') updates.push(`activated_at = COALESCE(activated_at, now())`);
    const query = `UPDATE tcr_campaigns SET ${updates.join(',')} WHERE id = $1::uuid`;
    await this.prisma.$executeRawUnsafe(
      query,
      id, ...params,
    );
  }

  // ---------- Number ↔ campaign binding -----------------------------------

  async assignNumber(tenantId: string, campaignId: string, senderId: string): Promise<void> {
    const campaign = await this.getCampaign(tenantId, campaignId);
    if (campaign.status !== 'ACTIVE') {
      throw new BadRequestException(
        `campaign ${campaignId} is ${campaign.status}; must be ACTIVE to assign numbers`,
      );
    }
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO tcr_campaign_numbers (campaign_id, sender_id)
       VALUES ($1::uuid, $2::uuid)
       ON CONFLICT (sender_id) DO UPDATE
         SET campaign_id = EXCLUDED.campaign_id, assigned_at = now()`,
      campaignId, senderId,
    );
  }

  async unassignNumber(senderId: string): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `DELETE FROM tcr_campaign_numbers WHERE sender_id = $1::uuid`,
      senderId,
    );
  }

  async listCampaignNumbers(campaignId: string): Promise<string[]> {
    const rows = await this.prisma.$queryRawUnsafe<{ sender_id: string }[]>(
      `SELECT sender_id FROM tcr_campaign_numbers WHERE campaign_id = $1::uuid`,
      campaignId,
    );
    return rows.map((r) => r.sender_id);
  }

  // ---------- Poll worker tick --------------------------------------------

  // Called by daily cron. Returns count polled. In real life this calls
  // the TCR API; here we just stamp last_polled_at so the test can prove
  // the row was visited.
  async pollOnce(limit = 50): Promise<{ polled: number }> {
    const limitVal = Math.max(1, Math.min(500, limit));
    const rows = await this.prisma.$queryRawUnsafe<{ id: string; kind: string }[]>(
      `SELECT id, 'brand' AS kind FROM tcr_brands
        WHERE status IN ('PENDING','VETTED')
          AND (last_polled_at IS NULL OR last_polled_at < now() - INTERVAL '6 hours')
        UNION ALL
       SELECT id, 'campaign' FROM tcr_campaigns
        WHERE status IN ('PENDING','ACTIVE')
          AND (last_polled_at IS NULL OR last_polled_at < now() - INTERVAL '6 hours')
        LIMIT $1::int`,
      limitVal,
    );
    for (const r of rows) {
      if (r.kind === 'brand') {
        await this.prisma.$executeRawUnsafe(
          `UPDATE tcr_brands SET last_polled_at = now() WHERE id = $1::uuid`,
          r.id,
        );
      } else {
        await this.prisma.$executeRawUnsafe(
          `UPDATE tcr_campaigns SET last_polled_at = now() WHERE id = $1::uuid`,
          r.id,
        );
      }
    }
    return { polled: rows.length };
  }
}

// ---------- Row mappers --------------------------------------------------

interface RawBrand {
  id: string; tenant_id: string; project_id: string | null;
  tcr_brand_id: string | null;
  legal_name: string; brand_name: string;
  entity_type: EntityType; ein: string | null;
  country: string; vertical: string | null; website: string | null;
  contact_email: string; contact_phone: string | null;
  status: BrandStatus; vetting_class: string;
  vetting_score: number | null;
  rejection_reason: string | null;
  submitted_at: Date | null; vetted_at: Date | null;
  last_polled_at: Date | null;
  created_at: Date; updated_at: Date;
}
function toBrand(r: RawBrand): TcrBrand {
  return {
    id: r.id, tenantId: r.tenant_id, projectId: r.project_id,
    tcrBrandId: r.tcr_brand_id,
    legalName: r.legal_name, brandName: r.brand_name,
    entityType: r.entity_type, ein: r.ein,
    country: r.country, vertical: r.vertical, website: r.website,
    contactEmail: r.contact_email, contactPhone: r.contact_phone,
    status: r.status, vettingClass: r.vetting_class,
    vettingScore: r.vetting_score,
    rejectionReason: r.rejection_reason,
    submittedAt: r.submitted_at?.toISOString() ?? null,
    vettedAt: r.vetted_at?.toISOString() ?? null,
    lastPolledAt: r.last_polled_at?.toISOString() ?? null,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

interface RawCampaign {
  id: string; tenant_id: string; project_id: string | null;
  brand_id: string; tcr_campaign_id: string | null;
  use_case: string; sub_use_cases: string[];
  description: string; sample_messages: string[];
  opt_in_message: string | null; opt_in_keywords: string[];
  opt_out_message: string | null; opt_out_keywords: string[];
  help_message: string | null; help_keywords: string[];
  embedded_link: boolean; embedded_phone: boolean;
  affiliate_marketing: boolean; age_gated: boolean;
  status: CampaignStatus;
  dca_status_json: Record<string, unknown>;
  throughput_tier: string | null;
  rejection_reason: string | null;
  submitted_at: Date | null; activated_at: Date | null;
  expires_at: Date | null; last_polled_at: Date | null;
  created_at: Date; updated_at: Date;
}
function toCampaign(r: RawCampaign): TcrCampaign {
  return {
    id: r.id, tenantId: r.tenant_id, projectId: r.project_id,
    brandId: r.brand_id, tcrCampaignId: r.tcr_campaign_id,
    useCase: r.use_case, subUseCases: r.sub_use_cases ?? [],
    description: r.description, sampleMessages: r.sample_messages ?? [],
    optInMessage: r.opt_in_message, optInKeywords: r.opt_in_keywords ?? [],
    optOutMessage: r.opt_out_message, optOutKeywords: r.opt_out_keywords ?? [],
    helpMessage: r.help_message, helpKeywords: r.help_keywords ?? [],
    embeddedLink: r.embedded_link, embeddedPhone: r.embedded_phone,
    affiliateMarketing: r.affiliate_marketing, ageGated: r.age_gated,
    status: r.status,
    dcaStatus: r.dca_status_json ?? {},
    throughputTier: r.throughput_tier,
    rejectionReason: r.rejection_reason,
    submittedAt: r.submitted_at?.toISOString() ?? null,
    activatedAt: r.activated_at?.toISOString() ?? null,
    expiresAt: r.expires_at?.toISOString() ?? null,
    lastPolledAt: r.last_polled_at?.toISOString() ?? null,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}
