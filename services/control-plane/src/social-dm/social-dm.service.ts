import { Injectable, NotFoundException, BadRequestException, ConflictException } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';
import { Audit } from '../audit/audit.interceptor.js';

const PLATFORMS = ['INSTAGRAM', 'MESSENGER', 'TELEGRAM', 'LINE', 'X', 'DISCORD', 'SLACK_CONNECT'] as const;

@Injectable()
export class SocialDmService {
  constructor(private readonly prisma: PrismaService) {}

  // ── Accounts ─────────────────────────────────────────────────────────────

  async listAccounts(projectId: string) {
    return this.prisma.$queryRawUnsafe<any[]>(
      `SELECT id, project_id, platform, display_name, platform_account_id,
              status, scopes, token_expires_at, last_webhook_at, created_at
         FROM social_dm_accounts WHERE project_id = $1 ORDER BY platform, display_name`,
      projectId,
    );
  }

  async getAccount(id: string, projectId: string) {
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT id, project_id, platform, display_name, platform_account_id,
              status, scopes, metadata_json, token_expires_at, last_webhook_at,
              created_at, updated_at
         FROM social_dm_accounts WHERE id = $1 AND project_id = $2`,
      id, projectId,
    );
    if (!row) throw new NotFoundException('Social DM account not found');
    return row;
  }

  @Audit('SOCIAL_DM_ACCOUNT_CONNECT', { resourceType: 'SOCIAL_DM_ACCOUNT' })
  async connectAccount(projectId: string, input: {
    platform: string; displayName: string; platformAccountId: string;
    credentialsEnc?: Buffer; webhookSecret?: string; scopes?: string[];
    metadataJson?: Record<string, any>; tokenExpiresAt?: Date;
  }) {
    if (!PLATFORMS.includes(input.platform as any)) {
      throw new BadRequestException(`Unsupported platform: ${input.platform}`);
    }
    const exists = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT id FROM social_dm_accounts
        WHERE project_id = $1 AND platform = $2 AND platform_account_id = $3`,
      projectId, input.platform, input.platformAccountId,
    );
    if (exists.length) throw new ConflictException('Account already connected');

    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `INSERT INTO social_dm_accounts
         (project_id, platform, display_name, platform_account_id,
          credentials_enc, webhook_secret, scopes, metadata_json, token_expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::text[],$9::jsonb,$10)
       RETURNING id, project_id, platform, display_name, status, created_at`,
      projectId, input.platform, input.displayName, input.platformAccountId,
      input.credentialsEnc ?? null, input.webhookSecret ?? null,
      input.scopes ?? [],
      JSON.stringify(input.metadataJson ?? {}),
      input.tokenExpiresAt ?? null,
    );
    return row;
  }

  async disconnectAccount(id: string, projectId: string) {
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `UPDATE social_dm_accounts SET status = 'DISCONNECTED', updated_at = now()
        WHERE id = $1 AND project_id = $2 RETURNING id, status`,
      id, projectId,
    );
    if (!row) throw new NotFoundException('Social DM account not found');
    return row;
  }

  async refreshToken(id: string, credentialsEnc: Buffer, tokenExpiresAt: Date) {
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `UPDATE social_dm_accounts
          SET credentials_enc = $2, token_expires_at = $3,
              status = 'ACTIVE', updated_at = now()
        WHERE id = $1 RETURNING id, status, token_expires_at`,
      id, credentialsEnc, tokenExpiresAt,
    );
    if (!row) throw new NotFoundException('Social DM account not found');
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO social_dm_token_refreshes (account_id, outcome)
       VALUES ($1,'SUCCESS')`, id,
    );
    return row;
  }

  async sweepExpiringTokens() {
    const expiring = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT id, platform FROM social_dm_accounts
        WHERE status = 'ACTIVE'
          AND token_expires_at IS NOT NULL
          AND token_expires_at < now() + interval '48 hours'
        LIMIT 100`,
    );
    // Real impl would enqueue OAuth refresh jobs; stub flags as TOKEN_EXPIRED
    for (const account of expiring) {
      await this.prisma.$executeRawUnsafe(
        `UPDATE social_dm_accounts SET status = 'TOKEN_EXPIRED', updated_at = now()
          WHERE id = $1 AND token_expires_at < now()`,
        account.id,
      );
    }
    return { checked: expiring.length };
  }

  // ── Routing rules ─────────────────────────────────────────────────────────

  async listRoutingRules(accountId: string) {
    return this.prisma.$queryRawUnsafe<any[]>(
      `SELECT id, priority, match_keywords, match_user_tags, default_assignee_id,
              auto_reply_template_id, conversation_tag, is_active, created_at
         FROM social_dm_routing_rules WHERE account_id = $1 ORDER BY priority`,
      accountId,
    );
  }

  async upsertRoutingRule(accountId: string, input: {
    id?: string; priority?: number; matchKeywords?: string[];
    matchUserTags?: string[]; defaultAssigneeId?: string;
    autoReplyTemplateId?: string; conversationTag?: string;
  }) {
    if (input.id) {
      const [row] = await this.prisma.$queryRawUnsafe<any[]>(
        `UPDATE social_dm_routing_rules
            SET priority               = COALESCE($3, priority),
                match_keywords         = COALESCE($4, match_keywords),
                match_user_tags        = COALESCE($5, match_user_tags),
                default_assignee_id    = COALESCE($6::uuid, default_assignee_id),
                auto_reply_template_id = COALESCE($7::uuid, auto_reply_template_id),
                conversation_tag       = COALESCE($8, conversation_tag)
          WHERE id = $1 AND account_id = $2 RETURNING *`,
        input.id, accountId, input.priority ?? null,
        input.matchKeywords ?? null, input.matchUserTags ?? null,
        input.defaultAssigneeId ?? null, input.autoReplyTemplateId ?? null,
        input.conversationTag ?? null,
      );
      if (!row) throw new NotFoundException('Routing rule not found');
      return row;
    }
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `INSERT INTO social_dm_routing_rules
         (account_id, priority, match_keywords, match_user_tags,
          default_assignee_id, auto_reply_template_id, conversation_tag)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      accountId, input.priority ?? 0,
      input.matchKeywords ?? [], input.matchUserTags ?? [],
      input.defaultAssigneeId ?? null, input.autoReplyTemplateId ?? null,
      input.conversationTag ?? null,
    );
    return row;
  }

  async deleteRoutingRule(id: string, accountId: string) {
    await this.prisma.$executeRawUnsafe(
      `DELETE FROM social_dm_routing_rules WHERE id = $1 AND account_id = $2`, id, accountId,
    );
  }

  // ── Sender profiles ───────────────────────────────────────────────────────

  async upsertSenderProfile(accountId: string, input: {
    platformUserId: string; displayName?: string; username?: string;
    avatarUrl?: string; followerCount?: number; contactId?: string;
    metadataJson?: Record<string, any>;
  }) {
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `INSERT INTO social_dm_sender_profiles
         (account_id, platform_user_id, display_name, username,
          avatar_url, follower_count, contact_id, metadata_json)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)
       ON CONFLICT (account_id, platform_user_id) DO UPDATE
         SET display_name   = COALESCE(EXCLUDED.display_name,   social_dm_sender_profiles.display_name),
             username       = COALESCE(EXCLUDED.username,       social_dm_sender_profiles.username),
             avatar_url     = COALESCE(EXCLUDED.avatar_url,     social_dm_sender_profiles.avatar_url),
             follower_count = COALESCE(EXCLUDED.follower_count, social_dm_sender_profiles.follower_count),
             contact_id     = COALESCE(EXCLUDED.contact_id,     social_dm_sender_profiles.contact_id),
             last_active_at = now()
       RETURNING *`,
      accountId, input.platformUserId, input.displayName ?? null, input.username ?? null,
      input.avatarUrl ?? null, input.followerCount ?? null, input.contactId ?? null,
      JSON.stringify(input.metadataJson ?? {}),
    );
    return row;
  }

  // ── Quota ─────────────────────────────────────────────────────────────────

  async incrementSendQuota(accountId: string): Promise<{ allowed: boolean }> {
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `INSERT INTO social_dm_send_quota (account_id, quota_date, sends_today, daily_limit)
       VALUES ($1, CURRENT_DATE, 1, 1000)
       ON CONFLICT (account_id) DO UPDATE
         SET sends_today = CASE
               WHEN social_dm_send_quota.quota_date < CURRENT_DATE THEN 1
               ELSE social_dm_send_quota.sends_today + 1
             END,
             quota_date  = CURRENT_DATE,
             updated_at  = now()
       RETURNING sends_today, daily_limit`,
      accountId,
    );
    return { allowed: row.sends_today <= row.daily_limit };
  }
}
