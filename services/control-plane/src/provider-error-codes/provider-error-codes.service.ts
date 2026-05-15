import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';

export type CanonicalCode =
  | 'INVALID_DESTINATION'
  | 'UNDELIVERABLE_TEMPORARY'
  | 'UNDELIVERABLE_PERMANENT'
  | 'BLOCKED_BY_CARRIER'
  | 'OPT_OUT'
  | 'RATE_LIMITED'
  | 'AUTH'
  | 'PROVIDER_OUTAGE'
  | 'COMPLIANCE'
  | 'UNKNOWN';

export type UnknownStatus = 'PENDING' | 'IGNORED';

interface UpsertMappingInput {
  provider: string;
  channel: string;
  code: string;
  canonicalCode: CanonicalCode;
  retryable: boolean;
  maxRetries?: number;
  description?: string;
  docsUrl?: string;
}

interface ResolveInput {
  provider: string;
  channel: string;
  code: string;
  sampleMessage?: string;
}

interface ResolveResult {
  found: boolean;
  canonicalCode: CanonicalCode;
  retryable: boolean;
  maxRetries: number;
}

interface Row { [key: string]: unknown }

@Injectable()
export class ProviderErrorCodesService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Mapping CRUD -------------------------------------------------

  listMappings(opts: { provider?: string; channel?: string; canonicalCode?: CanonicalCode } = {}) {
    const wheres: string[] = [];
    const params: unknown[] = [];
    let i = 1;
    if (opts.provider) { wheres.push(`provider = $${i++}`); params.push(opts.provider); }
    if (opts.channel) { wheres.push(`channel = $${i++}`); params.push(opts.channel); }
    if (opts.canonicalCode) { wheres.push(`canonical_code = $${i++}`); params.push(opts.canonicalCode); }
    const where = wheres.length ? `WHERE ${wheres.join(' AND ')}` : '';
    return this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM provider_error_codes ${where}
       ORDER BY observed_count DESC, provider, code`,
      ...params,
    );
  }

  async upsertMapping(input: UpsertMappingInput) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `INSERT INTO provider_error_codes
         (provider, channel, code, canonical_code, retryable, max_retries,
          description, docs_url)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (provider, channel, code) DO UPDATE
         SET canonical_code = EXCLUDED.canonical_code,
             retryable      = EXCLUDED.retryable,
             max_retries    = EXCLUDED.max_retries,
             description    = EXCLUDED.description,
             docs_url       = EXCLUDED.docs_url,
             updated_at     = now()
       RETURNING *`,
      input.provider,
      input.channel,
      input.code,
      input.canonicalCode,
      input.retryable,
      input.maxRetries ?? 0,
      input.description ?? null,
      input.docsUrl ?? null,
    );
    return rows[0];
  }

  async deleteMapping(id: string) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `DELETE FROM provider_error_codes WHERE id = $1 RETURNING id`,
      id,
    );
    if (!rows.length) throw new NotFoundException('Mapping not found');
  }

  // ---------- Resolve (hot-path) -------------------------------------------

  async resolve(input: ResolveInput): Promise<ResolveResult> {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `UPDATE provider_error_codes
       SET observed_count = observed_count + 1,
           last_seen_at   = now(),
           updated_at     = now()
       WHERE provider = $1 AND channel = $2 AND code = $3
       RETURNING canonical_code, retryable, max_retries`,
      input.provider, input.channel, input.code,
    );

    if (rows.length) {
      return {
        found: true,
        canonicalCode: rows[0]['canonical_code'] as CanonicalCode,
        retryable: rows[0]['retryable'] as boolean,
        maxRetries: rows[0]['max_retries'] as number,
      };
    }

    // Not found → log to unknown buffer and return UNKNOWN defaults
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO provider_error_codes_unknown
         (provider, channel, code, sample_message)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (provider, channel, code) DO UPDATE
         SET observed_count = provider_error_codes_unknown.observed_count + 1,
             last_seen_at   = now(),
             sample_message = COALESCE(EXCLUDED.sample_message,
                                       provider_error_codes_unknown.sample_message)`,
      input.provider,
      input.channel,
      input.code,
      input.sampleMessage ?? null,
    );

    return { found: false, canonicalCode: 'UNKNOWN', retryable: false, maxRetries: 0 };
  }

  // ---------- Unknown code queue -------------------------------------------

  listUnknown(status?: UnknownStatus) {
    if (status) {
      return this.prisma.$queryRawUnsafe<Row[]>(
        `SELECT * FROM provider_error_codes_unknown
         WHERE status = $1
         ORDER BY observed_count DESC, last_seen_at DESC`,
        status,
      );
    }
    return this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM provider_error_codes_unknown
       ORDER BY observed_count DESC, last_seen_at DESC`,
    );
  }

  async promoteUnknown(id: string, mapping: Omit<UpsertMappingInput, 'provider' | 'channel' | 'code'>) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM provider_error_codes_unknown WHERE id = $1`,
      id,
    );
    if (!rows.length) throw new NotFoundException('Unknown code entry not found');
    const row = rows[0];

    const created = await this.upsertMapping({
      provider: row['provider'] as string,
      channel: row['channel'] as string,
      code: row['code'] as string,
      ...mapping,
    });

    await this.prisma.$executeRawUnsafe(
      `DELETE FROM provider_error_codes_unknown WHERE id = $1`, id,
    );

    return created;
  }

  async ignoreUnknown(id: string) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `UPDATE provider_error_codes_unknown
       SET status = 'IGNORED' WHERE id = $1 RETURNING *`,
      id,
    );
    if (!rows.length) throw new NotFoundException('Unknown code entry not found');
    return rows[0];
  }

  // ---------- Coverage stats -----------------------------------------------

  coverageStats() {
    return this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT provider, channel,
              COUNT(*)::int AS total_mappings,
              SUM(observed_count)::bigint AS total_observations,
              MAX(last_seen_at) AS last_seen_at
       FROM provider_error_codes
       GROUP BY provider, channel
       ORDER BY total_observations DESC`,
    );
  }
}
