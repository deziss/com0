import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';
import { Audit } from '../audit/audit.interceptor.js';
import { TrialConversionService } from '../trial-conversion/trial-conversion.service.js';
import { OnboardingSequenceService } from '../onboarding-sequence/onboarding-sequence.service.js';

interface TenantRow {
  id: string;
  name: string;
  slug: string;
  status: string;
  region: string;
  plan: string;
  hipaa_enabled: boolean;
  pci_scope: boolean;
  data_residency: string;
  stripe_customer_id: string | null;
  razorpay_customer_id: string | null;
  max_projects: number | null;
  metadata_json: unknown;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
}

@Injectable()
export class TenantService {
  private readonly log = new Logger(TenantService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly trial: TrialConversionService,
    private readonly onboarding: OnboardingSequenceService,
  ) {}

  @Audit('tenant.create', { resourceType: 'Tenant' })
  async create(input: {
    ownerUserId: string;
    ownerEmail?: string;
    ownerName?: string;
    name: string;
    slug: string;
    region?: string;
    trialPlanTier?: string;
    trialDurationDays?: number;
  }) {
    const [tenant] = await this.prisma.$queryRawUnsafe<TenantRow[]>(
      `INSERT INTO tenants (name, slug, status, region)
       VALUES ($1, $2, 'ACTIVE'::"TenantStatus", $3)
       RETURNING *`,
      input.name,
      input.slug,
      input.region ?? 'us-east-1',
    );
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO tenant_members (tenant_id, user_id, role, accepted_at)
       VALUES ($1::uuid, $2::uuid, 'SUPERADMIN'::"MemberRole", now())`,
      tenant.id,
      input.ownerUserId,
    );

    // Fan out to onboarding + trial. Both are best-effort: a tenant
    // shouldn't fail to create if the growth-side wiring is unhappy.
    await this.trial
      .startTrial({
        tenantId: tenant.id,
        planTier: input.trialPlanTier ?? 'STARTER',
        durationDays: input.trialDurationDays ?? 14,
        startedBy: input.ownerUserId,
      })
      .catch((err) => this.log.warn(`trial enroll skipped: ${err?.message ?? err}`));

    if (input.ownerEmail) {
      await this.onboarding
        .enroll({
          tenantId: tenant.id,
          recipientEmail: input.ownerEmail,
          recipientName: input.ownerName,
        })
        .catch((err) => this.log.warn(`onboarding enroll skipped: ${err?.message ?? err}`));
    }

    return tenant;
  }

  listForUser(userId: string) {
    return this.prisma.$queryRawUnsafe<Array<TenantRow & { role: string }>>(
      `SELECT t.*, tm.role
       FROM tenant_members tm
       JOIN tenants t ON t.id = tm.tenant_id
       WHERE tm.user_id = $1::uuid AND t.deleted_at IS NULL
       ORDER BY t.created_at ASC`,
      userId,
    );
  }

  async get(id: string) {
    const [row] = await this.prisma.$queryRawUnsafe<TenantRow[]>(
      `SELECT * FROM tenants WHERE id = $1::uuid AND deleted_at IS NULL`,
      id,
    );
    if (!row) throw new BadRequestException('tenant not found');
    return row;
  }

  async getBySlug(slug: string) {
    const [row] = await this.prisma.$queryRawUnsafe<TenantRow[]>(
      `SELECT * FROM tenants WHERE slug = $1 AND deleted_at IS NULL`,
      slug,
    );
    if (!row) throw new BadRequestException('tenant not found');
    return row;
  }

  @Audit('tenant.update', { resourceType: 'Tenant' })
  async update(
    id: string,
    patch: {
      name?: string;
      region?: string;
      plan?: string;
      stripeCustomerId?: string;
      razorpayCustomerId?: string;
      maxProjects?: number;
    },
  ) {
    const [row] = await this.prisma.$queryRawUnsafe<TenantRow[]>(
      `UPDATE tenants
       SET name                 = COALESCE($2, name),
           region               = COALESCE($3, region),
           plan                 = COALESCE($4, plan),
           stripe_customer_id   = COALESCE($5, stripe_customer_id),
           razorpay_customer_id = COALESCE($6, razorpay_customer_id),
           max_projects         = COALESCE($7::int, max_projects),
           updated_at           = now()
       WHERE id = $1::uuid AND deleted_at IS NULL
       RETURNING *`,
      id,
      patch.name ?? null,
      patch.region ?? null,
      patch.plan ?? null,
      patch.stripeCustomerId ?? null,
      patch.razorpayCustomerId ?? null,
      patch.maxProjects ?? null,
    );
    if (!row) throw new BadRequestException('tenant not found');
    return row;
  }

  @Audit('tenant.suspend', { resourceType: 'Tenant' })
  async suspend(id: string) {
    await this.prisma.$executeRawUnsafe(
      `UPDATE tenants SET status = 'SUSPENDED'::"TenantStatus", updated_at = now() WHERE id = $1::uuid`,
      id,
    );
  }

  @Audit('tenant.delete', { resourceType: 'Tenant' })
  async softDelete(id: string) {
    await this.prisma.$executeRawUnsafe(
      `UPDATE tenants SET status = 'DELETED'::"TenantStatus", deleted_at = now(), updated_at = now()
       WHERE id = $1::uuid`,
      id,
    );
  }
}
