// Number Management — 10DLC brand + campaign registration, plus number
// lifecycle (search, purchase, port, suspend).
//
// 10DLC compliance is the chokepoint for US A2P SMS. The flow is:
//
//   1. Register a *brand* with TCR (The Campaign Registry) — your legal
//      entity, with EIN, address, vetted website. Approval is async.
//   2. Register one or more *campaigns* — each a use case (marketing,
//      OTP, polling, etc) with sample messages, opt-in proof, and the
//      TCR brand id linked. Approval is async.
//   3. Assign campaign(s) to phone numbers (via your provider — Twilio,
//      Vonage, etc). The number's `lifecycleJson.tcrCampaignId` is the
//      contract: dispatchers refuse to send without one in production.
//
// All TCR submissions are persisted on the SenderIdentity row's
// `lifecycleJson` blob so the dashboard + dispatchers see the same
// state. The actual TCR API calls happen in the dns-verifier-style
// background worker; this service is the source of truth for the
// dashboard.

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
    | 'MARKETING'
    | 'ACCOUNT_NOTIFICATION'
    | 'TWO_FACTOR_AUTH'
    | 'CUSTOMER_CARE'
    | 'DELIVERY_NOTIFICATION'
    | 'POLLING_VOTING'
    | 'PUBLIC_SERVICE';
  description: string;
  sampleMessages: string[];                // 1–5 samples; TCR demands ≥ 1
  optInWorkflow: string;
  helpMessage: string;
  optOutKeywords: string[];                // STOP, UNSUBSCRIBE, CANCEL, …
  status: Status;
  rejectionReason: string | null;
  submittedAt: string | null;
}

export interface NumberRecord {
  id: string;
  identifier: string;                      // E.164
  countryCode: string | null;
  displayName: string | null;
  status: 'PENDING' | 'VERIFIED' | 'ACTIVE' | 'SUSPENDED' | 'PORTING_OUT';
  capabilities: string[];
  brandId: string | null;
  campaignId: string | null;
  throughputTier: string | null;
}

@Injectable()
export class NumbersService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Brand --------------------------------------------------------

  async registerBrand(
    tenantId: string,
    projectId: string,
    input: Omit<BrandRegistration, 'brandId' | 'status' | 'rejectionReason' | 'submittedAt'>,
  ): Promise<BrandRegistration> {
    const brandId = `BRAND_${crypto.randomBytes(8).toString('hex').toUpperCase()}`;
    const tenantMeta = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { metadataJson: true },
    });
    if (!tenantMeta) throw new NotFoundException('tenant not found');
    const meta = (tenantMeta.metadataJson ?? {}) as Record<string, unknown>;
    const tcr = (meta.tcr ?? {}) as Record<string, unknown>;
    const brands = ((tcr.brands ?? {}) as Record<string, BrandRegistration>) ?? {};

    const next: BrandRegistration = {
      brandId,
      legalName: input.legalName,
      ein: input.ein,
      website: input.website,
      vertical: input.vertical,
      contactEmail: input.contactEmail,
      contactPhone: input.contactPhone,
      status: 'SUBMITTED',
      rejectionReason: null,
      submittedAt: new Date().toISOString(),
    };
    brands[brandId] = next;
    void projectId;

    await this.prisma.tenant.update({
      where: { id: tenantId },
      data: { metadataJson: { ...meta, tcr: { ...tcr, brands } } as any },
    });

    // In production, hand off to a TCR worker that polls until APPROVED.
    return next;
  }

  async listBrands(tenantId: string): Promise<BrandRegistration[]> {
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { metadataJson: true },
    });
    if (!tenant) return [];
    const meta = (tenant.metadataJson ?? {}) as Record<string, unknown>;
    const tcr = (meta.tcr ?? {}) as Record<string, unknown>;
    const brands = (tcr.brands ?? {}) as Record<string, BrandRegistration>;
    return Object.values(brands).sort((a, b) =>
      (b.submittedAt ?? '').localeCompare(a.submittedAt ?? ''),
    );
  }

  // ---------- Campaign -----------------------------------------------------

  async registerCampaign(
    tenantId: string,
    projectId: string,
    input: Omit<CampaignRegistration, 'campaignId' | 'status' | 'rejectionReason' | 'submittedAt'>,
  ): Promise<CampaignRegistration> {
    if (!input.sampleMessages?.length) {
      throw new BadRequestException('TCR requires at least one sample message');
    }
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { metadataJson: true },
    });
    if (!tenant) throw new NotFoundException('tenant not found');
    const meta = (tenant.metadataJson ?? {}) as Record<string, unknown>;
    const tcr = (meta.tcr ?? {}) as Record<string, unknown>;
    const brands = (tcr.brands ?? {}) as Record<string, BrandRegistration>;

    if (!brands[input.brandId]) {
      throw new BadRequestException(`brand ${input.brandId} not found — register a brand first`);
    }
    const campaigns = ((tcr.campaigns ?? {}) as Record<string, CampaignRegistration>) ?? {};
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
    void projectId;

    await this.prisma.tenant.update({
      where: { id: tenantId },
      data: { metadataJson: { ...meta, tcr: { ...tcr, campaigns } } as any },
    });
    return next;
  }

  async listCampaigns(tenantId: string): Promise<CampaignRegistration[]> {
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { metadataJson: true },
    });
    if (!tenant) return [];
    const meta = (tenant.metadataJson ?? {}) as Record<string, unknown>;
    const tcr = (meta.tcr ?? {}) as Record<string, unknown>;
    const campaigns = (tcr.campaigns ?? {}) as Record<string, CampaignRegistration>;
    return Object.values(campaigns).sort((a, b) =>
      (b.submittedAt ?? '').localeCompare(a.submittedAt ?? ''),
    );
  }

  // ---------- Numbers ------------------------------------------------------

  async listNumbers(tenantId: string, projectId: string): Promise<NumberRecord[]> {
    const senders = await this.prisma.senderIdentity.findMany({
      where: { tenantId, projectId, channel: 'SMS' },
      orderBy: { createdAt: 'desc' },
    });
    return senders.map((s) => {
      const lc = (s.lifecycleJson ?? {}) as Record<string, unknown>;
      return {
        id: s.id,
        identifier: s.identifier,
        countryCode: s.countryCode,
        displayName: s.displayName,
        status: s.status as NumberRecord['status'],
        capabilities: s.capabilities,
        brandId: typeof lc.tcrBrandId === 'string' ? lc.tcrBrandId : null,
        campaignId: typeof lc.tcrCampaignId === 'string' ? lc.tcrCampaignId : null,
        throughputTier: s.throughputTier,
      };
    });
  }

  async assignCampaign(
    tenantId: string,
    projectId: string,
    senderId: string,
    campaignId: string,
  ): Promise<NumberRecord> {
    // Verify campaign exists.
    const campaigns = await this.listCampaigns(tenantId);
    const campaign = campaigns.find((c) => c.campaignId === campaignId);
    if (!campaign) throw new BadRequestException('campaign not found');
    if (campaign.status !== 'APPROVED' && campaign.status !== 'SUBMITTED') {
      throw new BadRequestException(`campaign is ${campaign.status}; not eligible for assignment`);
    }

    const sender = await this.prisma.senderIdentity.findFirst({
      where: { id: senderId, tenantId, projectId, channel: 'SMS' },
    });
    if (!sender) throw new NotFoundException('number not found');

    const lc = (sender.lifecycleJson ?? {}) as Record<string, unknown>;
    const updated = await this.prisma.senderIdentity.update({
      where: { id: senderId },
      data: {
        lifecycleJson: {
          ...lc,
          tcrBrandId: campaign.brandId,
          tcrCampaignId: campaignId,
          tcrAssignedAt: new Date().toISOString(),
        } as any,
      },
    });

    const lcOut = (updated.lifecycleJson ?? {}) as Record<string, unknown>;
    return {
      id: updated.id,
      identifier: updated.identifier,
      countryCode: updated.countryCode,
      displayName: updated.displayName,
      status: updated.status as NumberRecord['status'],
      capabilities: updated.capabilities,
      brandId: typeof lcOut.tcrBrandId === 'string' ? lcOut.tcrBrandId : null,
      campaignId: typeof lcOut.tcrCampaignId === 'string' ? lcOut.tcrCampaignId : null,
      throughputTier: updated.throughputTier,
    };
  }
}
