// Contact preference center.
//
// Every message footer gets a "manage preferences" link containing a signed
// token. A contact clicks it → lands on the hosted page (or tenant's own
// page embedding the widget) → toggles channels/topics → we write
// contact_preferences rows.
//
// Design choices:
//
//   • Token is HMAC-SHA256(tenantId + contactId + projectId + issuedAt)
//     with a TTL. No DB lookup needed to validate — we verify the signature
//     inline, then check the expiry. The `used_at` stamp (written on first
//     use) is a convenience for analytics; we don't block re-use (a contact
//     may submit the form multiple times).
//
//   • HARD_UNSUBSCRIBE cannot be reversed by the tenant via the API — only
//     the contact can re-opt-in. This is required for CAN-SPAM + CASL
//     compliance and matches the mental model: "I unsubscribed from all"
//     should not be silently overridden by a CSV import.
//
//   • Preferences are read at dispatch time by the suppression layer. We
//     keep the schema simple: (contact, channel, topic) → status. A "all"
//     topic row is a wildcard — it matches any topic on that channel.

import {
  BadRequestException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';
import { ConsentService } from '../consent/consent.service.js';

export interface PreferenceCenterConfig {
  id: string;
  tenantId: string;
  projectId: string;
  title: string;
  logoUrl: string | null;
  allowedChannels: string[];
  topics: string[];
  mode: 'FULL' | 'UNSUBSCRIBE_ONLY';
  customCss: string | null;
  tokenTtlHours: number;
}

export interface ContactPreference {
  id: string;
  contactId: string;
  channel: string;
  topic: string;
  status: 'OPTED_IN' | 'OPTED_OUT' | 'HARD_UNSUBSCRIBE';
  source: string;
  changedAt: string;
}

const SIGNING_KEY = () =>
  process.env.PREFERENCE_TOKEN_KEY ?? 'dev-pref-token-key-change-me';

@Injectable()
export class PreferenceCenterService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly consent: ConsentService,
  ) {}

  // ---------- Config CRUD -------------------------------------------------

  async getConfig(tenantId: string, projectId: string): Promise<PreferenceCenterConfig | null> {
    const rows = await this.prisma.$queryRawUnsafe<RawConfig[]>(
      `SELECT * FROM preference_center_configs
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid`,
      tenantId, projectId,
    );
    return rows.length ? toConfig(rows[0]) : null;
  }

  async upsertConfig(input: {
    tenantId: string;
    projectId: string;
    title?: string;
    logoUrl?: string;
    allowedChannels?: string[];
    topics?: string[];
    mode?: 'FULL' | 'UNSUBSCRIBE_ONLY';
    customCss?: string;
    tokenTtlHours?: number;
  }): Promise<PreferenceCenterConfig> {
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO preference_center_configs
        (tenant_id, project_id, title, logo_url, allowed_channels, topics,
         mode, custom_css, token_ttl_hours)
       VALUES ($1::uuid,$2::uuid,$3,$4,$5::text[],$6::text[],$7,$8,$9)
       ON CONFLICT (project_id) DO UPDATE SET
         title = EXCLUDED.title,
         logo_url = EXCLUDED.logo_url,
         allowed_channels = EXCLUDED.allowed_channels,
         topics = EXCLUDED.topics,
         mode = EXCLUDED.mode,
         custom_css = EXCLUDED.custom_css,
         token_ttl_hours = EXCLUDED.token_ttl_hours`,
      input.tenantId, input.projectId,
      input.title ?? 'Manage your notifications',
      input.logoUrl ?? null,
      input.allowedChannels ?? ['email', 'sms', 'whatsapp', 'push'],
      input.topics ?? ['marketing', 'product', 'transactional'],
      input.mode ?? 'FULL',
      input.customCss ?? null,
      input.tokenTtlHours ?? 72,
    );
    return (await this.getConfig(input.tenantId, input.projectId))!;
  }

  // ---------- Token management --------------------------------------------

  // Called by the messaging pipeline when embedding footer links.
  issueToken(input: { tenantId: string; projectId: string; contactId: string; ttlHours: number }): string {
    const issuedAt = Date.now();
    const payload = `${input.tenantId}:${input.projectId}:${input.contactId}:${issuedAt}:${input.ttlHours}`;
    const sig = crypto.createHmac('sha256', SIGNING_KEY()).update(payload).digest('base64url');
    return `${Buffer.from(payload).toString('base64url')}.${sig}`;
  }

  verifyToken(token: string): {
    tenantId: string;
    projectId: string;
    contactId: string;
    issuedAt: number;
    ttlHours: number;
  } {
    const [payloadB64, sig] = token.split('.');
    if (!payloadB64 || !sig) throw new UnauthorizedException('malformed preference token');
    const payload = Buffer.from(payloadB64, 'base64url').toString('utf8');
    const expected = crypto.createHmac('sha256', SIGNING_KEY()).update(payload).digest('base64url');
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) {
      throw new UnauthorizedException('invalid preference token signature');
    }
    const [tenantId, projectId, contactId, issuedAtStr, ttlStr] = payload.split(':');
    const issuedAt = Number(issuedAtStr);
    const ttlHours = Number(ttlStr);
    if (Date.now() > issuedAt + ttlHours * 3_600_000) {
      throw new UnauthorizedException('preference token expired');
    }
    return { tenantId, projectId, contactId, issuedAt, ttlHours };
  }

  // ---------- Preference reads / writes -----------------------------------

  async listPreferences(tenantId: string, contactId: string): Promise<ContactPreference[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawPref[]>(
      `SELECT * FROM contact_preferences
       WHERE tenant_id = $1::uuid AND contact_id = $2::uuid
       ORDER BY channel, topic`,
      tenantId, contactId,
    );
    return rows.map(toPref);
  }

  async setPreference(input: {
    tenantId: string;
    contactId: string;
    channel: string;
    topic: string;
    status: 'OPTED_IN' | 'OPTED_OUT' | 'HARD_UNSUBSCRIBE';
    source: string;
    ipAddress?: string;
    userAgent?: string;
  }): Promise<ContactPreference> {
    // Cannot downgrade a HARD_UNSUBSCRIBE via API — only the contact can.
    if (input.source !== 'preference_center' && input.status !== 'HARD_UNSUBSCRIBE') {
      const existing = await this.prisma.$queryRawUnsafe<RawPref[]>(
        `SELECT * FROM contact_preferences
         WHERE tenant_id = $1::uuid AND contact_id = $2::uuid
           AND channel = $3 AND topic = $4`,
        input.tenantId, input.contactId, input.channel, input.topic,
      );
      if (existing[0]?.status === 'HARD_UNSUBSCRIBE') {
        throw new BadRequestException(
          'cannot override a HARD_UNSUBSCRIBE — the contact must re-opt-in themselves',
        );
      }
    }
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO contact_preferences
        (id, tenant_id, contact_id, channel, topic, status, source, ip_address, user_agent)
       VALUES ($1::uuid,$2::uuid,$3::uuid,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (tenant_id, contact_id, channel, topic) DO UPDATE SET
         status = EXCLUDED.status,
         source = EXCLUDED.source,
         ip_address = EXCLUDED.ip_address,
         user_agent = EXCLUDED.user_agent,
         changed_at = now()`,
      id, input.tenantId, input.contactId, input.channel, input.topic,
      input.status, input.source,
      input.ipAddress ?? null, input.userAgent ?? null,
    );
    const [row] = await this.prisma.$queryRawUnsafe<RawPref[]>(
      `SELECT * FROM contact_preferences
       WHERE tenant_id = $1::uuid AND contact_id = $2::uuid
         AND channel = $3 AND topic = $4`,
      input.tenantId, input.contactId, input.channel, input.topic,
    );
    return toPref(row);
  }

  // Bulk unsubscribe — one click "unsubscribe from all" from a footer link.
  async unsubscribeAll(input: {
    tenantId: string;
    contactId: string;
    projectId?: string;
    ipAddress?: string;
    userAgent?: string;
  }): Promise<void> {
    // Insert a wildcard HARD_UNSUBSCRIBE row for channel='all', topic='all'.
    // The suppression layer matches (all, all) → block every channel.
    await this.setPreference({
      ...input,
      channel: 'all',
      topic: 'all',
      status: 'HARD_UNSUBSCRIBE',
      source: 'preference_center',
    });
    if (input.projectId) {
      await this.consent
        .revokeAll(input.projectId, input.contactId, 'PREFERENCE_CENTER_UNSUBSCRIBE')
        .catch(() => undefined);
    }
  }

  // Called by the suppression service before every dispatch.
  async isAllowed(input: {
    tenantId: string;
    contactId: string;
    channel: string;
    topic: string;
  }): Promise<boolean> {
    const rows = await this.prisma.$queryRawUnsafe<{ status: string }[]>(
      `SELECT status FROM contact_preferences
       WHERE tenant_id = $1::uuid AND contact_id = $2::uuid
         AND (
           (channel = $3 AND topic = $4) OR
           (channel = $3 AND topic = 'all') OR
           (channel = 'all' AND topic = 'all')
         )
       ORDER BY
         CASE WHEN channel = 'all' THEN 2 ELSE 1 END ASC,
         CASE WHEN topic   = 'all' THEN 2 ELSE 1 END ASC
       LIMIT 1`,
      input.tenantId, input.contactId, input.channel, input.topic,
    );
    if (!rows.length) return true; // no explicit preference → allow
    return rows[0].status === 'OPTED_IN';
  }

  // ---------- Token page endpoint (no-auth) --------------------------------

  // Returns config + current preferences for the preference center page.
  async resolveTokenPage(token: string): Promise<{
    config: PreferenceCenterConfig;
    preferences: ContactPreference[];
    contactId: string;
  }> {
    const claims = this.verifyToken(token);
    const config = await this.getConfig(claims.tenantId, claims.projectId);
    if (!config) throw new NotFoundException('preference center not configured');
    // Mark used (best-effort, analytics only)
    void this.prisma.$executeRawUnsafe(
      `INSERT INTO preference_tokens
        (token, tenant_id, project_id, contact_id, expires_at)
       VALUES ($1,$2::uuid,$3::uuid,$4::uuid, to_timestamp($5))
       ON CONFLICT (token) DO UPDATE SET used_at = COALESCE(preference_tokens.used_at, now())`,
      token, claims.tenantId, claims.projectId, claims.contactId,
      (claims.issuedAt + claims.ttlHours * 3_600_000) / 1000,
    ).catch(() => void 0);
    const preferences = await this.listPreferences(claims.tenantId, claims.contactId);
    return { config, preferences, contactId: claims.contactId };
  }
}

// ---------- Row mappers --------------------------------------------------

interface RawConfig {
  id: string; tenant_id: string; project_id: string; title: string;
  logo_url: string | null; allowed_channels: string[]; topics: string[];
  mode: 'FULL' | 'UNSUBSCRIBE_ONLY'; custom_css: string | null; token_ttl_hours: number;
}
function toConfig(r: RawConfig): PreferenceCenterConfig {
  return {
    id: r.id, tenantId: r.tenant_id, projectId: r.project_id, title: r.title,
    logoUrl: r.logo_url, allowedChannels: r.allowed_channels, topics: r.topics,
    mode: r.mode, customCss: r.custom_css, tokenTtlHours: r.token_ttl_hours,
  };
}
interface RawPref {
  id: string; contact_id: string; channel: string; topic: string;
  status: 'OPTED_IN' | 'OPTED_OUT' | 'HARD_UNSUBSCRIBE'; source: string; changed_at: Date;
}
function toPref(r: RawPref): ContactPreference {
  return {
    id: r.id, contactId: r.contact_id, channel: r.channel, topic: r.topic,
    status: r.status, source: r.source, changedAt: r.changed_at.toISOString(),
  };
}
