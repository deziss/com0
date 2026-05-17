import { Injectable, NotFoundException, ConflictException, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';

@Injectable()
export class RcsService {
  constructor(private readonly prisma: PrismaService) {}

  // ── Accounts ─────────────────────────────────────────────────────────────

  async listAccounts(projectId: string) {
    return this.prisma.$queryRawUnsafe<any[]>(
      `SELECT id, project_id, agent_id, display_name, description, logo_url,
              brand_color, status, sms_fallback_enabled, sms_fallback_sender_id,
              created_at, updated_at
         FROM rcs_accounts
        WHERE project_id = $1
        ORDER BY display_name`,
      projectId,
    );
  }

  async getAccount(id: string, projectId: string) {
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT * FROM rcs_accounts WHERE id = $1 AND project_id = $2`,
      id, projectId,
    );
    if (!row) throw new NotFoundException('RCS account not found');
    return row;
  }

  async createAccount(projectId: string, tenantId: string, input: {
    agentId: string; displayName: string; description?: string;
    logoUrl?: string; brandColor?: string; smsFallbackEnabled?: boolean;
    smsFallbackSenderId?: string;
  }) {
    const exists = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT id FROM rcs_accounts WHERE agent_id = $1`, input.agentId,
    );
    if (exists.length) throw new ConflictException('Agent ID already registered');

    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `INSERT INTO rcs_accounts
         (tenant_id, project_id, agent_id, display_name, description, logo_url,
          brand_color, sms_fallback_enabled, sms_fallback_sender_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       RETURNING *`,
      tenantId, projectId, input.agentId, input.displayName,
      input.description ?? null, input.logoUrl ?? null, input.brandColor ?? null,
      input.smsFallbackEnabled ?? true, input.smsFallbackSenderId ?? null,
    );
    return row;
  }

  async updateAccount(id: string, projectId: string, input: {
    displayName?: string; description?: string; logoUrl?: string;
    brandColor?: string; smsFallbackEnabled?: boolean; smsFallbackSenderId?: string;
  }) {
    await this.getAccount(id, projectId);
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `UPDATE rcs_accounts
          SET display_name           = COALESCE($3, display_name),
              description            = COALESCE($4, description),
              logo_url               = COALESCE($5, logo_url),
              brand_color            = COALESCE($6, brand_color),
              sms_fallback_enabled   = COALESCE($7, sms_fallback_enabled),
              sms_fallback_sender_id = COALESCE($8, sms_fallback_sender_id),
              updated_at             = now()
        WHERE id = $1 AND project_id = $2
        RETURNING *`,
      id, projectId, input.displayName ?? null, input.description ?? null,
      input.logoUrl ?? null, input.brandColor ?? null,
      input.smsFallbackEnabled ?? null, input.smsFallbackSenderId ?? null,
    );
    return row;
  }

  async setAccountStatus(id: string, status: string) {
    const ALLOWED = ['PENDING_VERIFICATION', 'VERIFIED', 'SUSPENDED', 'DEACTIVATED'];
    if (!ALLOWED.includes(status)) throw new BadRequestException(`Invalid status: ${status}`);
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `UPDATE rcs_accounts SET status = $2, updated_at = now()
        WHERE id = $1 RETURNING id, status`,
      id, status,
    );
    if (!row) throw new NotFoundException('RCS account not found');
    return row;
  }

  // ── Rich Cards ────────────────────────────────────────────────────────────

  async listRichCards(accountId: string) {
    return this.prisma.$queryRawUnsafe<any[]>(
      `SELECT id, name, card_type, card_width, media_url, media_type, media_height,
              title, description, suggestions, carousel_cards, created_at
         FROM rcs_rich_cards WHERE account_id = $1 ORDER BY name`,
      accountId,
    );
  }

  async createRichCard(accountId: string, projectId: string, input: {
    name: string; cardType?: string; cardWidth?: string; mediaUrl?: string;
    mediaType?: string; mediaHeight?: string; title?: string; description?: string;
    suggestions?: any[]; carouselCards?: any[];
  }) {
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `INSERT INTO rcs_rich_cards
         (account_id, project_id, name, card_type, card_width, media_url, media_type,
          media_height, title, description, suggestions, carousel_cards)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12::jsonb)
       RETURNING *`,
      accountId, projectId, input.name,
      input.cardType ?? 'STANDALONE', input.cardWidth ?? 'MEDIUM',
      input.mediaUrl ?? null, input.mediaType ?? null,
      input.mediaHeight ?? 'MEDIUM', input.title ?? null, input.description ?? null,
      JSON.stringify(input.suggestions ?? []),
      JSON.stringify(input.carouselCards ?? []),
    );
    return row;
  }

  async deleteRichCard(id: string, accountId: string) {
    await this.prisma.$executeRawUnsafe(
      `DELETE FROM rcs_rich_cards WHERE id = $1 AND account_id = $2`, id, accountId,
    );
  }

  // ── Capability cache ──────────────────────────────────────────────────────

  async checkCapability(phoneE164: string): Promise<{ hasRcs: boolean; fromCache: boolean }> {
    const [cached] = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT has_rcs FROM rcs_capability_cache
        WHERE phone_e164 = $1 AND expires_at > now()`,
      phoneE164,
    );
    if (cached) return { hasRcs: cached.has_rcs, fromCache: true };

    // Stub: real impl calls Google RBM reachability API
    const hasRcs = false;
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO rcs_capability_cache (phone_e164, has_rcs, expires_at)
       VALUES ($1, $2, now() + interval '24 hours')
       ON CONFLICT (phone_e164) DO UPDATE
         SET has_rcs = EXCLUDED.has_rcs,
             checked_at = now(),
             expires_at = EXCLUDED.expires_at`,
      phoneE164, hasRcs,
    );
    return { hasRcs, fromCache: false };
  }

  async sweepExpiredCapabilityCache() {
    const result = await this.prisma.$executeRawUnsafe(
      `DELETE FROM rcs_capability_cache WHERE expires_at < now()`,
    );
    return { deleted: result };
  }

  // ── Analytics ─────────────────────────────────────────────────────────────

  async sendStats(projectId: string, from: Date, to: Date) {
    return this.prisma.$queryRawUnsafe<any[]>(
      `SELECT status, COUNT(*) AS count
         FROM rcs_send_events
        WHERE project_id = $1 AND sent_at BETWEEN $2 AND $3
        GROUP BY status`,
      projectId, from, to,
    );
  }
}
