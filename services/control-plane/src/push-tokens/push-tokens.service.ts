import { Injectable, NotFoundException, ConflictException } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';
import { Audit } from '../audit/audit.interceptor.js';

@Injectable()
export class PushTokensService {
  constructor(private readonly prisma: PrismaService) {}

  // ── Credentials ───────────────────────────────────────────────────────────

  async listCredentials(projectId: string) {
    return this.prisma.$queryRawUnsafe<any[]>(
      `SELECT id, project_id, app_id, platform, is_active, created_at, updated_at
         FROM push_credentials WHERE project_id = $1 ORDER BY app_id, platform`,
      projectId,
    );
  }

  @Audit('PUSH_CREDENTIAL_CREATE', { resourceType: 'PUSH_CREDENTIAL' })
  async createCredential(projectId: string, input: {
    appId: string; platform: string; credentialsEnc: Buffer;
  }) {
    const existing = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT id FROM push_credentials
        WHERE project_id = $1 AND app_id = $2 AND platform = $3 AND is_active = true`,
      projectId, input.appId, input.platform,
    );
    if (existing.length) throw new ConflictException('Active credential already exists for this app/platform');

    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `INSERT INTO push_credentials (project_id, app_id, platform, credentials_enc)
       VALUES ($1,$2,$3,$4) RETURNING id, project_id, app_id, platform, is_active, created_at`,
      projectId, input.appId, input.platform, input.credentialsEnc,
    );
    return row;
  }

  async deactivateCredential(id: string, projectId: string) {
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `UPDATE push_credentials SET is_active = false, updated_at = now()
        WHERE id = $1 AND project_id = $2 RETURNING id`,
      id, projectId,
    );
    if (!row) throw new NotFoundException('Push credential not found');
    return row;
  }

  // ── Device tokens ─────────────────────────────────────────────────────────

  async registerToken(projectId: string, input: {
    platform: string; token: string; appId: string; contactId?: string;
    environment?: string; deviceId?: string; deviceName?: string;
    appVersion?: string; osVersion?: string; locale?: string; timezone?: string;
  }) {
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `INSERT INTO push_device_tokens
         (project_id, contact_id, platform, token, app_id, environment,
          device_id, device_name, app_version, os_version, locale, timezone)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       ON CONFLICT (token, app_id) WHERE is_active = true
       DO UPDATE SET last_seen_at = now(),
                     contact_id   = COALESCE(EXCLUDED.contact_id, push_device_tokens.contact_id),
                     device_name  = COALESCE(EXCLUDED.device_name,  push_device_tokens.device_name),
                     app_version  = COALESCE(EXCLUDED.app_version,  push_device_tokens.app_version),
                     os_version   = COALESCE(EXCLUDED.os_version,   push_device_tokens.os_version),
                     locale       = COALESCE(EXCLUDED.locale,       push_device_tokens.locale),
                     timezone     = COALESCE(EXCLUDED.timezone,     push_device_tokens.timezone),
                     updated_at   = now()
       RETURNING id, project_id, platform, app_id, is_active, last_seen_at, registered_at`,
      projectId, input.contactId ?? null, input.platform, input.token, input.appId,
      input.environment ?? 'PRODUCTION', input.deviceId ?? null, input.deviceName ?? null,
      input.appVersion ?? null, input.osVersion ?? null, input.locale ?? null, input.timezone ?? null,
    );
    return row;
  }

  async deregisterToken(tokenId: string, projectId: string) {
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `UPDATE push_device_tokens
          SET is_active = false, deactivated_at = now(),
              deactivation_reason = 'EXPLICIT_UNREGISTER', updated_at = now()
        WHERE id = $1 AND project_id = $2 RETURNING id`,
      tokenId, projectId,
    );
    if (!row) throw new NotFoundException('Device token not found');
    return row;
  }

  async listTokensForContact(projectId: string, contactId: string) {
    return this.prisma.$queryRawUnsafe<any[]>(
      `SELECT id, platform, app_id, environment, device_name, app_version,
              os_version, locale, timezone, last_seen_at, registered_at
         FROM push_device_tokens
        WHERE project_id = $1 AND contact_id = $2 AND is_active = true
        ORDER BY last_seen_at DESC`,
      projectId, contactId,
    );
  }

  // ── Topic subscriptions ───────────────────────────────────────────────────

  async subscribeTopic(projectId: string, tokenId: string, topic: string) {
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO push_topic_subscriptions (project_id, token_id, topic)
       VALUES ($1,$2,$3) ON CONFLICT (token_id, topic) DO NOTHING`,
      projectId, tokenId, topic,
    );
  }

  async unsubscribeTopic(tokenId: string, topic: string) {
    await this.prisma.$executeRawUnsafe(
      `DELETE FROM push_topic_subscriptions WHERE token_id = $1 AND topic = $2`,
      tokenId, topic,
    );
  }

  async listTopicSubscribers(projectId: string, topic: string) {
    return this.prisma.$queryRawUnsafe<any[]>(
      `SELECT t.id, t.platform, t.app_id, t.contact_id, t.last_seen_at
         FROM push_topic_subscriptions s
         JOIN push_device_tokens t ON t.id = s.token_id
        WHERE s.project_id = $1 AND s.topic = $2 AND t.is_active = true
        ORDER BY t.last_seen_at DESC`,
      projectId, topic,
    );
  }

  // ── Maintenance ───────────────────────────────────────────────────────────

  async markTokenUnregistered(token: string, appId: string) {
    await this.prisma.$executeRawUnsafe(
      `UPDATE push_device_tokens
          SET is_active = false, deactivated_at = now(),
              deactivation_reason = 'PROVIDER_INVALID', updated_at = now()
        WHERE token = $1 AND app_id = $2 AND is_active = true`,
      token, appId,
    );
  }

  async sweepInactiveTokens(inactiveDays = 180) {
    const result = await this.prisma.$executeRawUnsafe(
      `UPDATE push_device_tokens
          SET is_active = false, deactivated_at = now(),
              deactivation_reason = 'TTL_EXPIRED', updated_at = now()
        WHERE is_active = true
          AND last_seen_at < now() - ($1 || ' days')::interval`,
      String(inactiveDays),
    );
    return { deactivated: result };
  }

  async tokenStats(projectId: string) {
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT
         COUNT(*)                                                      AS total_active,
         COUNT(*) FILTER (WHERE platform LIKE 'FCM%')                 AS fcm,
         COUNT(*) FILTER (WHERE platform LIKE 'APNS%')                AS apns,
         COUNT(*) FILTER (WHERE platform = 'HMS')                     AS hms,
         COUNT(*) FILTER (WHERE platform IN ('SAFARI','WEBPUSH'))     AS web,
         COUNT(DISTINCT contact_id) FILTER (WHERE contact_id IS NOT NULL) AS unique_contacts
       FROM push_device_tokens
       WHERE project_id = $1 AND is_active = true`,
      projectId,
    );
    return row;
  }
}
