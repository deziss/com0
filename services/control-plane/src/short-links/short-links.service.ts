import {
  Injectable,
  NotFoundException,
  ConflictException,
} from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';
import * as crypto from 'node:crypto';

export type LinkStatus = 'ACTIVE' | 'EXPIRED' | 'DISABLED';

interface CreateLinkInput {
  tenantId: string;
  projectId: string;
  destinationUrl: string;
  domain?: string;
  slug?: string;
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
  utmContent?: string;
  messageId?: string;
  campaignId?: string;
  contactId?: string;
  expiresAt?: string;
}

interface RecordClickInput {
  domain: string;
  slug: string;
  contactId?: string;
  countryCode?: string;
  regionCode?: string;
  ipPrefix?: string;
  clientType?: string;
}

interface Row { [key: string]: unknown }

function generateSlug(len = 6): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = crypto.randomBytes(len);
  return Array.from(bytes).map((b) => chars[b % chars.length]).join('');
}

@Injectable()
export class ShortLinksService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Link CRUD ----------------------------------------------------

  listLinks(projectId: string, status?: LinkStatus, limit = 50) {
    if (status) {
      return this.prisma.$queryRawUnsafe<Row[]>(
        `SELECT * FROM short_links
         WHERE project_id = $1 AND status = $2
         ORDER BY created_at DESC LIMIT $3`,
        projectId, status, limit,
      );
    }
    return this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM short_links WHERE project_id = $1
       ORDER BY created_at DESC LIMIT $2`,
      projectId, limit,
    );
  }

  async getLink(id: string, tenantId: string) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM short_links WHERE id = $1 AND tenant_id = $2`,
      id, tenantId,
    );
    if (!rows.length) throw new NotFoundException('Short link not found');
    return rows[0];
  }

  async createLink(input: CreateLinkInput) {
    const domain = input.domain ?? 'c0.link';
    let slug = input.slug;
    if (!slug) {
      // Generate unique slug — retry on collision
      for (let attempt = 0; attempt < 5; attempt++) {
        const candidate = generateSlug(6);
        const existing = await this.prisma.$queryRawUnsafe<Row[]>(
          `SELECT id FROM short_links WHERE domain = $1 AND slug = $2`,
          domain, candidate,
        );
        if (!existing.length) { slug = candidate; break; }
      }
      if (!slug) throw new ConflictException('Could not generate unique slug; retry');
    } else {
      const existing = await this.prisma.$queryRawUnsafe<Row[]>(
        `SELECT id FROM short_links WHERE domain = $1 AND slug = $2`,
        domain, slug,
      );
      if (existing.length) throw new ConflictException(`Slug '${slug}' already taken on ${domain}`);
    }

    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `INSERT INTO short_links
         (tenant_id, project_id, slug, domain, destination_url,
          utm_source, utm_medium, utm_campaign, utm_content,
          message_id, campaign_id, contact_id, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       RETURNING *`,
      input.tenantId,
      input.projectId,
      slug,
      domain,
      input.destinationUrl,
      input.utmSource ?? null,
      input.utmMedium ?? null,
      input.utmCampaign ?? null,
      input.utmContent ?? null,
      input.messageId ?? null,
      input.campaignId ?? null,
      input.contactId ?? null,
      input.expiresAt ?? null,
    );
    return rows[0];
  }

  async disable(id: string, tenantId: string) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `UPDATE short_links SET status = 'DISABLED'
       WHERE id = $1 AND tenant_id = $2 RETURNING *`,
      id, tenantId,
    );
    if (!rows.length) throw new NotFoundException('Short link not found');
    return rows[0];
  }

  // ---------- Redirect (hot-path, called by edge redirect service) ---------

  async resolveRedirect(domain: string, slug: string): Promise<{
    destinationUrl: string;
    linkId: string;
  }> {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id, destination_url, utm_source, utm_medium,
              utm_campaign, utm_content, expires_at, status
       FROM short_links
       WHERE domain = $1 AND slug = $2`,
      domain, slug,
    );
    if (!rows.length) throw new NotFoundException('Link not found');
    const link = rows[0];
    if (link['status'] !== 'ACTIVE') throw new NotFoundException('Link is not active');
    if (link['expires_at'] && new Date(link['expires_at'] as string) < new Date()) {
      await this.prisma.$executeRawUnsafe(
        `UPDATE short_links SET status = 'EXPIRED' WHERE id = $1`, link['id'],
      );
      throw new NotFoundException('Link has expired');
    }

    // Build destination with UTM params
    let dest = link['destination_url'] as string;
    const utmParts: string[] = [];
    if (link['utm_source']) utmParts.push(`utm_source=${encodeURIComponent(link['utm_source'] as string)}`);
    if (link['utm_medium']) utmParts.push(`utm_medium=${encodeURIComponent(link['utm_medium'] as string)}`);
    if (link['utm_campaign']) utmParts.push(`utm_campaign=${encodeURIComponent(link['utm_campaign'] as string)}`);
    if (link['utm_content']) utmParts.push(`utm_content=${encodeURIComponent(link['utm_content'] as string)}`);
    if (utmParts.length) {
      dest += (dest.includes('?') ? '&' : '?') + utmParts.join('&');
    }

    return { destinationUrl: dest, linkId: link['id'] as string };
  }

  // ---------- Click recording ----------------------------------------------

  async recordClick(input: RecordClickInput & { linkId: string }) {
    const ipPrefix = input.ipPrefix ?? null;

    // Check uniqueness for this ip_prefix+link combo
    const dedup = ipPrefix
      ? await this.prisma.$queryRawUnsafe<Row[]>(
          `SELECT 1 FROM short_link_clicks
           WHERE link_id = $1 AND ip_prefix = $2
           ORDER BY clicked_at DESC LIMIT 1`,
          input.linkId, ipPrefix,
        )
      : [];
    const isUnique = dedup.length === 0;

    await this.prisma.$executeRawUnsafe(
      `INSERT INTO short_link_clicks
         (link_id, contact_id, country_code, region_code, ip_prefix,
          client_type, is_unique)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      input.linkId,
      input.contactId ?? null,
      input.countryCode ?? null,
      input.regionCode ?? null,
      ipPrefix,
      input.clientType ?? 'UNKNOWN',
      isUnique,
    );

    await this.prisma.$executeRawUnsafe(
      `UPDATE short_links
       SET click_count = click_count + 1,
           unique_click_count = unique_click_count + $2
       WHERE id = $1`,
      input.linkId, isUnique ? 1 : 0,
    );
  }

  async trackAndRedirect(domain: string, slug: string, clickMeta: Omit<RecordClickInput, 'domain' | 'slug'>) {
    const { destinationUrl, linkId } = await this.resolveRedirect(domain, slug);
    // Fire-and-forget click tracking; don't block the redirect
    this.recordClick({ ...clickMeta, domain, slug, linkId }).catch(() => {});
    return destinationUrl;
  }

  // ---------- Analytics ---------------------------------------------------

  clickStats(linkId: string, tenantId: string, days = 30) {
    return this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT
         date_trunc('day', clicked_at)::date AS day,
         COUNT(*)::int AS total_clicks,
         COUNT(*) FILTER (WHERE is_unique)::int AS unique_clicks,
         COUNT(DISTINCT country_code)::int AS countries
       FROM short_link_clicks c
       JOIN short_links l ON l.id = c.link_id
       WHERE c.link_id = $1
         AND l.tenant_id = $2
         AND c.clicked_at >= now() - ($3 || ' days')::interval
       GROUP BY 1 ORDER BY 1 DESC`,
      linkId, tenantId, days,
    );
  }

  // ---------- Expiry sweep (cron-callable) ---------------------------------

  sweepExpired() {
    return this.prisma.$executeRawUnsafe(
      `UPDATE short_links SET status = 'EXPIRED'
       WHERE status = 'ACTIVE' AND expires_at < now()`,
    );
  }
}
