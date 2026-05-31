import { Injectable, NotFoundException, ConflictException } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';
import * as dns from 'node:dns/promises';

export type IpStatus = 'ACTIVE' | 'WARMUP' | 'BLACKLISTED' | 'RETIRED' | 'SUSPENDED';
export type DnsblSeverity = 'CRITICAL' | 'WARNING';
export type DnsblResponseKind = 'A' | 'TXT' | 'AAAA';
export type ListingState = 'LISTED' | 'CLEARED';

interface AddIpInput {
  ipAddress: string;
  pool?: string;
  tenantId?: string;
  region: string;
}

interface AddProviderInput {
  name: string;
  zone: string;
  severity?: DnsblSeverity;
  responseKind?: DnsblResponseKind;
}

interface RecordSnapshotInput {
  ipId: string;
  snapshotDate: string;
  reputationScore: number;
  bounceRate?: number;
  spamRate?: number;
  dnsblHits?: number;
  metadataJson?: Record<string, unknown>;
}

interface Row { [key: string]: unknown }

@Injectable()
export class EmailReputationService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Sending IPs --------------------------------------------------

  listIps(opts: { pool?: string; status?: IpStatus; tenantId?: string } = {}) {
    const wheres: string[] = [];
    const params: unknown[] = [];
    let i = 1;
    if (opts.pool) { wheres.push(`pool = $${i++}`); params.push(opts.pool); }
    if (opts.status) { wheres.push(`status = $${i++}`); params.push(opts.status); }
    if (opts.tenantId) { wheres.push(`tenant_id = $${i++}`); params.push(opts.tenantId); }
    const where = wheres.length ? `WHERE ${wheres.join(' AND ')}` : '';
    return this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM email_sending_ips ${where} ORDER BY created_at DESC`,
      ...params,
    );
  }

  async addIp(input: AddIpInput) {
    const existing = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id FROM email_sending_ips WHERE ip_address = $1`,
      input.ipAddress,
    );
    if (existing.length) throw new ConflictException('IP already registered');
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `INSERT INTO email_sending_ips (ip_address, pool, tenant_id, region)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      input.ipAddress,
      input.pool ?? 'shared',
      input.tenantId ?? null,
      input.region,
    );
    return rows[0];
  }

  async setIpStatus(id: string, status: IpStatus) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `UPDATE email_sending_ips SET status = $1, updated_at = now()
       WHERE id = $2 RETURNING *`,
      status, id,
    );
    if (!rows.length) throw new NotFoundException('IP not found');
    return rows[0];
  }

  // Worst-case IP status across a tenant's sending pool. Used by
  // warmup-ramp.advance() as a precondition: if any tenant IP is
  // BLACKLISTED or SUSPENDED, freezing the ramp is more useful than
  // letting it ramp into a worse hole. Returns null when the tenant
  // owns no IPs (shared-pool customers; the shared-pool IPs are
  // tenant_id=NULL).
  async tenantWorstStatus(tenantId: string): Promise<IpStatus | null> {
    const rows = await this.prisma.$queryRawUnsafe<{ status: IpStatus }[]>(
      `SELECT status FROM email_sending_ips WHERE tenant_id = $1`,
      tenantId,
    );
    if (rows.length === 0) return null;
    // Priority: BLACKLISTED > SUSPENDED > anything else healthy.
    const priority: Record<IpStatus, number> = {
      BLACKLISTED: 4,
      SUSPENDED: 3,
      RETIRED: 2,
      WARMUP: 1,
      ACTIVE: 0,
    };
    let worst: IpStatus = rows[0].status;
    for (const r of rows) {
      if (priority[r.status] > priority[worst]) worst = r.status;
    }
    return worst;
  }

  // ---------- DNSBL providers ----------------------------------------------

  listProviders() {
    return this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM email_dnsbl_providers ORDER BY name`,
    );
  }

  async addProvider(input: AddProviderInput) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `INSERT INTO email_dnsbl_providers (name, zone, severity, response_kind)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (name) DO UPDATE
         SET zone = EXCLUDED.zone,
             severity = EXCLUDED.severity,
             response_kind = EXCLUDED.response_kind
       RETURNING *`,
      input.name,
      input.zone,
      input.severity ?? 'CRITICAL',
      input.responseKind ?? 'A',
    );
    return rows[0];
  }

  async setProviderEnabled(id: string, enabled: boolean) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `UPDATE email_dnsbl_providers SET enabled = $1 WHERE id = $2 RETURNING *`,
      enabled, id,
    );
    if (!rows.length) throw new NotFoundException('DNSBL provider not found');
    return rows[0];
  }

  // ---------- Listings (check results) -------------------------------------

  listListings(ipId: string) {
    return this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT l.*, p.name AS provider_name, p.zone, p.severity
       FROM email_dnsbl_listings l
       JOIN email_dnsbl_providers p ON p.id = l.provider_id
       WHERE l.ip_id = $1
       ORDER BY l.last_seen_at DESC`,
      ipId,
    );
  }

  activeListings() {
    return this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT l.*, i.ip_address, p.name AS provider_name, p.severity
       FROM email_dnsbl_listings l
       JOIN email_sending_ips i ON i.id = l.ip_id
       JOIN email_dnsbl_providers p ON p.id = l.provider_id
       WHERE l.state = 'LISTED'
       ORDER BY l.last_seen_at DESC`,
    );
  }

  // ---------- Reputation snapshots -----------------------------------------

  listSnapshots(ipId: string, limit = 30) {
    return this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM email_ip_reputation_snapshots
       WHERE ip_id = $1
       ORDER BY snapshot_date DESC
       LIMIT $2`,
      ipId, limit,
    );
  }

  async recordSnapshot(input: RecordSnapshotInput) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `INSERT INTO email_ip_reputation_snapshots
         (ip_id, snapshot_date, reputation_score, bounce_rate, spam_rate,
          dnsbl_hits, metadata_json)
       VALUES ($1, $2::date, $3, $4, $5, $6, $7)
       ON CONFLICT (ip_id, snapshot_date) DO UPDATE
         SET reputation_score = EXCLUDED.reputation_score,
             bounce_rate      = EXCLUDED.bounce_rate,
             spam_rate        = EXCLUDED.spam_rate,
             dnsbl_hits       = EXCLUDED.dnsbl_hits,
             metadata_json    = EXCLUDED.metadata_json
       RETURNING *`,
      input.ipId,
      input.snapshotDate,
      input.reputationScore,
      input.bounceRate ?? null,
      input.spamRate ?? null,
      input.dnsblHits ?? 0,
      JSON.stringify(input.metadataJson ?? {}),
    );
    return rows[0];
  }

  // ---------- Check worker (cron-callable) ---------------------------------

  async checkOnce(): Promise<{ checked: number; hits: number; blacklisted: number }> {
    const ips = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM email_sending_ips WHERE status IN ('ACTIVE','WARMUP')`,
    );
    const providers = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM email_dnsbl_providers WHERE enabled = TRUE`,
    );

    let hits = 0;
    let blacklisted = 0;

    for (const ip of ips) {
      let ipHits = 0;
      for (const provider of providers) {
        const reversed = (ip['ip_address'] as string)
          .split('.')
          .reverse()
          .join('.');
        const lookupHost = `${reversed}.${provider['zone']}`;
        let listed = false;
        let responseText: string | null = null;
        try {
          if (provider['response_kind'] === 'TXT') {
            const recs = await dns.resolveTxt(lookupHost);
            listed = recs.length > 0;
            responseText = recs.map((r) => r.join('')).join('; ');
          } else {
            await dns.resolve4(lookupHost);
            listed = true;
          }
        } catch {
          // NXDOMAIN → not listed
        }

        if (listed) {
          hits++;
          ipHits++;
          await this.prisma.$executeRawUnsafe(
            `INSERT INTO email_dnsbl_listings
               (ip_id, provider_id, state, response_text, last_seen_at)
             VALUES ($1, $2, 'LISTED', $3, now())
             ON CONFLICT (ip_id, provider_id) DO UPDATE
               SET state = 'LISTED',
                   response_text = EXCLUDED.response_text,
                   last_seen_at  = now(),
                   cleared_at    = NULL`,
            ip['id'], provider['id'], responseText,
          );
          if (provider['severity'] === 'CRITICAL') {
            await this.prisma.$executeRawUnsafe(
              `UPDATE email_sending_ips SET status = 'BLACKLISTED', updated_at = now()
               WHERE id = $1 AND status NOT IN ('RETIRED','SUSPENDED')`,
              ip['id'],
            );
            blacklisted++;
          }
        } else {
          // Clear any existing listing for this combo
          await this.prisma.$executeRawUnsafe(
            `UPDATE email_dnsbl_listings
             SET state = 'CLEARED', cleared_at = now()
             WHERE ip_id = $1 AND provider_id = $2 AND state = 'LISTED'`,
            ip['id'], provider['id'],
          );
        }
      }

      // Update reputation_score on the IP (simple heuristic: 100 - hits*10)
      const score = Math.max(0, 100 - ipHits * 10);
      await this.prisma.$executeRawUnsafe(
        `UPDATE email_sending_ips
         SET reputation_score = $1, last_scored_at = now(), updated_at = now()
         WHERE id = $2`,
        score, ip['id'],
      );
    }

    return { checked: ips.length, hits, blacklisted };
  }
}
