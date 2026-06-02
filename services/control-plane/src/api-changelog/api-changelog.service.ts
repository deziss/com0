// API changelog + version tracker.
//
// Serves two audiences:
//
//   1. Docs site & developers — public feed of all published changelog entries,
//      filterable by version, change type, path, and tag.
//
//   2. Enterprise operators — opt-in webhook / email digest for BREAKING and
//      DEPRECATION entries before they go live so they can test ahead of the
//      sunset date.
//
// Version string convention: date-based (`2024-05-01`). Clients pass the
// version in the `Com0-Version` request header; the gateway routes to the
// matching behaviour. This service owns the registry of valid versions but
// NOT the routing logic (that lives in the gateway Kong plugin).
//
// Breaking-change notification flow:
//   1. Admin creates a BREAKING entry (published=FALSE, removed_in set).
//   2. On next `notifyBreaking()` sweep (daily cron), we find entries where
//      published=TRUE AND notified_at IS NULL AND change_type IN (BREAKING,
//      DEPRECATION) and fire webhooks to all tenants that subscribed to the
//      `api.breaking_change` event type.
//   3. We stamp notified_at so the sweep doesn't double-send.

import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type ChangeType = 'ADDITIVE' | 'BEHAVIORAL' | 'BREAKING' | 'DEPRECATION' | 'SECURITY';
export type VersionStatus = 'BETA' | 'GA' | 'DEPRECATED' | 'SUNSET';

export interface ApiVersion {
  id: string;
  version: string;
  status: VersionStatus;
  gaAt: string | null;
  deprecatedAt: string | null;
  sunsetAt: string | null;
  releaseNotes: string | null;
  createdAt: string;
}

export interface ChangelogEntry {
  id: string;
  version: string;
  changeType: ChangeType;
  method: string | null;
  path: string | null;
  title: string;
  description: string | null;
  migrationGuide: string | null;
  removedIn: string | null;
  tags: string[];
  published: boolean;
  notifiedAt: string | null;
  createdAt: string;
}

export interface ChangelogFilter {
  version?: string;
  changeType?: ChangeType;
  tag?: string;
  publishedOnly?: boolean;
}

@Injectable()
export class ApiChangelogService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Version management ------------------------------------------

  async listVersions(): Promise<ApiVersion[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawVersion[]>(
      `SELECT * FROM api_versions ORDER BY version DESC`,
    );
    return rows.map(toVersion);
  }

  async currentVersion(): Promise<ApiVersion | null> {
    const rows = await this.prisma.$queryRawUnsafe<RawVersion[]>(
      `SELECT * FROM api_versions WHERE status = 'GA' ORDER BY version DESC LIMIT 1`,
    );
    return rows.length ? toVersion(rows[0]) : null;
  }

  async createVersion(input: {
    version: string;
    status?: VersionStatus;
    releaseNotes?: string;
    gaAt?: string;
    sunsetAt?: string;
  }): Promise<ApiVersion> {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.version)) {
      throw new BadRequestException('version must be YYYY-MM-DD');
    }
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO api_versions
        (id, version, status, ga_at, sunset_at, release_notes)
       VALUES ($1::uuid, $2, $3, $4, $5, $6)`,
      id,
      input.version,
      input.status ?? 'BETA',
      input.gaAt ? new Date(input.gaAt) : null,
      input.sunsetAt ? new Date(input.sunsetAt) : null,
      input.releaseNotes ?? null,
    );
    const [row] = await this.prisma.$queryRawUnsafe<RawVersion[]>(
      `SELECT * FROM api_versions WHERE id = $1::uuid`,
      id,
    );
    return toVersion(row);
  }

  async promoteVersion(version: string, to: VersionStatus): Promise<void> {
    const updates: string[] = [`status = '${to}'`];
    if (to === 'GA') updates.push(`ga_at = COALESCE(ga_at, now())`);
    if (to === 'DEPRECATED') updates.push(`deprecated_at = COALESCE(deprecated_at, now())`);
    const result = await this.prisma.$executeRawUnsafe(
      `UPDATE api_versions SET version = version ${updates.length ? ', ' + updates.join(',') : ''} WHERE version = $1`,
      version,
    );
    if (result === 0) throw new NotFoundException(`version ${version} not found`);
  }

  // ---------- Changelog entries -------------------------------------------

  async listEntries(filter: ChangelogFilter = {}): Promise<ChangelogEntry[]> {
    const params: unknown[] = [];
    const clauses: string[] = [];
    if (filter.version) {
      params.push(filter.version);
      clauses.push(`AND version = $${params.length}`);
    }
    if (filter.changeType) {
      params.push(filter.changeType);
      clauses.push(`AND change_type = $${params.length}`);
    }
    if (filter.tag) {
      params.push(filter.tag);
      clauses.push(`AND $${params.length} = ANY(tags)`);
    }
    if (filter.publishedOnly !== false) {
      clauses.push(`AND published = TRUE`);
    }
    const rows = await this.prisma.$queryRawUnsafe<RawEntry[]>(
      `SELECT * FROM api_changelog_entries
       WHERE 1=1 ${clauses.join(' ')}
       ORDER BY created_at DESC`,
      ...params,
    );
    return rows.map(toEntry);
  }

  async createEntry(input: {
    version: string;
    changeType: ChangeType;
    title: string;
    method?: string;
    path?: string;
    description?: string;
    migrationGuide?: string;
    removedIn?: string;
    tags?: string[];
    published?: boolean;
  }): Promise<ChangelogEntry> {
    const versions = await this.prisma.$queryRawUnsafe<{ version: string }[]>(
      `SELECT version FROM api_versions WHERE version = $1`,
      input.version,
    );
    if (!versions.length) {
      throw new BadRequestException(`version ${input.version} does not exist`);
    }
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO api_changelog_entries
        (id, version, change_type, method, path, title, description,
         migration_guide, removed_in, tags, published)
       VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,$8,$9,$10::text[],$11)`,
      id, input.version, input.changeType,
      input.method ?? null, input.path ?? null,
      input.title, input.description ?? null,
      input.migrationGuide ?? null, input.removedIn ?? null,
      input.tags ?? [],
      input.published ?? false,
    );
    const [row] = await this.prisma.$queryRawUnsafe<RawEntry[]>(
      `SELECT * FROM api_changelog_entries WHERE id = $1::uuid`,
      id,
    );
    return toEntry(row);
  }

  async publishEntry(id: string): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE api_changelog_entries SET published = TRUE WHERE id = $1::uuid`,
      id,
    );
  }

  // ---------- Breaking-change notification sweep --------------------------

  // Called by the daily cron. Returns count of notifications fired.
  async notifyBreaking(): Promise<{ notified: number }> {
    const entries = await this.prisma.$queryRawUnsafe<RawEntry[]>(
      `SELECT * FROM api_changelog_entries
       WHERE published = TRUE
         AND notified_at IS NULL
         AND change_type IN ('BREAKING','DEPRECATION')`,
    );
    if (entries.length === 0) return { notified: 0 };

    // Load all tenants subscribed to the `api.breaking_change` webhook topic.
    type WebhookRow = { id: string; tenant_id: string; url: string; secret: string | null };
    const webhooks = await this.prisma.$queryRawUnsafe<WebhookRow[]>(
      `SELECT id, tenant_id, url, signing_secret AS secret FROM webhooks
       WHERE enabled = TRUE
         AND '${"api.breaking_change"}' = ANY(topics)`,
    ).catch(() => [] as WebhookRow[]);

    const payload = {
      event: 'api.breaking_change',
      entries: entries.map(toEntry),
      sentAt: new Date().toISOString(),
    };
    const body = JSON.stringify(payload);

    for (const wh of webhooks) {
      const sig = wh.secret
        ? `v1=${crypto.createHmac('sha256', wh.secret).update(body).digest('hex')}`
        : '';
      await fetch(wh.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(sig ? { 'X-Com0-Signature': `t=${Math.floor(Date.now() / 1000)},${sig}` } : {}),
        },
        body,
        signal: AbortSignal.timeout(8_000),
      }).catch(() => void 0);
    }

    // Stamp notified_at on all entries processed.
    const ids = entries.map((e) => e.id);
    await this.prisma.$executeRawUnsafe(
      `UPDATE api_changelog_entries SET notified_at = now()
       WHERE id = ANY($1::uuid[])`,
      ids,
    );

    return { notified: entries.length };
  }
}

// ---------- Row mappers --------------------------------------------------

interface RawVersion {
  id: string; version: string; status: VersionStatus;
  ga_at: Date | null; deprecated_at: Date | null; sunset_at: Date | null;
  release_notes: string | null; created_at: Date;
}
function toVersion(r: RawVersion): ApiVersion {
  return {
    id: r.id, version: r.version, status: r.status,
    gaAt: r.ga_at?.toISOString() ?? null,
    deprecatedAt: r.deprecated_at?.toISOString() ?? null,
    sunsetAt: r.sunset_at?.toISOString() ?? null,
    releaseNotes: r.release_notes,
    createdAt: r.created_at.toISOString(),
  };
}

interface RawEntry {
  id: string; version: string; change_type: ChangeType;
  method: string | null; path: string | null; title: string;
  description: string | null; migration_guide: string | null;
  removed_in: string | null; tags: string[];
  published: boolean; notified_at: Date | null; created_at: Date;
}
function toEntry(r: RawEntry): ChangelogEntry {
  return {
    id: r.id, version: r.version, changeType: r.change_type,
    method: r.method, path: r.path, title: r.title,
    description: r.description, migrationGuide: r.migration_guide,
    removedIn: r.removed_in, tags: r.tags ?? [],
    published: r.published,
    notifiedAt: r.notified_at?.toISOString() ?? null,
    createdAt: r.created_at.toISOString(),
  };
}
