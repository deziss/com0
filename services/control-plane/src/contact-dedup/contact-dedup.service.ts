import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';

export type MergeCondition = 'EMAIL_EXACT' | 'PHONE_EXACT' | 'NAME_FUZZY' | 'SOCIAL_ID';
export type CandidateStatus = 'PENDING' | 'MERGED' | 'DISMISSED';

interface CreateRuleInput {
  tenantId: string;
  conditions: MergeCondition[];
  autoMergeThreshold?: number;
  minScore?: number;
}

interface MergeInput {
  tenantId: string;
  canonicalId: string;
  absorbedId: string;
  actorId?: string;
  actorKind?: string;
  candidateId?: string;
}

interface Row { [key: string]: unknown }

@Injectable()
export class ContactDedupService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Merge rules --------------------------------------------------

  listRules(tenantId: string) {
    return this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM contact_merge_rules
       WHERE tenant_id = $1 ORDER BY created_at`,
      tenantId,
    );
  }

  async createRule(input: CreateRuleInput) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `INSERT INTO contact_merge_rules
         (tenant_id, conditions, auto_merge_threshold, min_score)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      input.tenantId,
      input.conditions,
      input.autoMergeThreshold ?? null,
      input.minScore ?? 0.7,
    );
    return rows[0];
  }

  async setRuleEnabled(id: string, tenantId: string, enabled: boolean) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `UPDATE contact_merge_rules SET enabled = $1
       WHERE id = $2 AND tenant_id = $3 RETURNING *`,
      enabled, id, tenantId,
    );
    if (!rows.length) throw new NotFoundException('Rule not found');
    return rows[0];
  }

  async deleteRule(id: string, tenantId: string) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `DELETE FROM contact_merge_rules
       WHERE id = $1 AND tenant_id = $2 RETURNING id`,
      id, tenantId,
    );
    if (!rows.length) throw new NotFoundException('Rule not found');
  }

  // ---------- Candidates ---------------------------------------------------

  listCandidates(tenantId: string, status?: CandidateStatus, limit = 50) {
    if (status) {
      return this.prisma.$queryRawUnsafe<Row[]>(
        `SELECT * FROM contact_merge_candidates
         WHERE tenant_id = $1 AND status = $2
         ORDER BY score DESC, created_at DESC LIMIT $3`,
        tenantId, status, limit,
      );
    }
    return this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM contact_merge_candidates
       WHERE tenant_id = $1
       ORDER BY score DESC, created_at DESC LIMIT $2`,
      tenantId, limit,
    );
  }

  async dismissCandidate(id: string, tenantId: string, reviewedBy: string) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `UPDATE contact_merge_candidates
       SET status = 'DISMISSED', reviewed_by = $3, reviewed_at = now()
       WHERE id = $1 AND tenant_id = $2 AND status = 'PENDING'
       RETURNING *`,
      id, tenantId, reviewedBy,
    );
    if (!rows.length) throw new NotFoundException('Candidate not found or not PENDING');
    return rows[0];
  }

  // ---------- Merge execution ----------------------------------------------

  async merge(input: MergeInput) {
    if (input.canonicalId === input.absorbedId) {
      throw new BadRequestException('Cannot merge a contact with itself');
    }

    // Snapshot the absorbed contact
    const absorbedRows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM contacts WHERE id = $1 AND tenant_id = $2`,
      input.absorbedId, input.tenantId,
    );
    if (!absorbedRows.length) throw new NotFoundException('Absorbed contact not found');
    const absorbed = absorbedRows[0];

    // Verify canonical exists
    const canonicalRows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id FROM contacts WHERE id = $1 AND tenant_id = $2`,
      input.canonicalId, input.tenantId,
    );
    if (!canonicalRows.length) throw new NotFoundException('Canonical contact not found');

    // Reparent all message references
    await this.prisma.$executeRawUnsafe(
      `UPDATE messages SET contact_id = $1 WHERE contact_id = $2`,
      input.canonicalId, input.absorbedId,
    );

    // Soft-delete the absorbed contact
    await this.prisma.$executeRawUnsafe(
      `UPDATE contacts SET deleted_at = now() WHERE id = $1`,
      input.absorbedId,
    );

    // Mark candidate as merged if provided
    if (input.candidateId) {
      await this.prisma.$executeRawUnsafe(
        `UPDATE contact_merge_candidates
         SET status = 'MERGED', reviewed_by = $2, reviewed_at = now()
         WHERE id = $1`,
        input.candidateId, input.actorId ?? null,
      );
    }

    // Write history
    const historyRows = await this.prisma.$queryRawUnsafe<Row[]>(
      `INSERT INTO contact_merge_history
         (tenant_id, canonical_id, absorbed_id, absorbed_snapshot,
          actor_id, actor_kind, candidate_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       RETURNING *`,
      input.tenantId,
      input.canonicalId,
      input.absorbedId,
      JSON.stringify(absorbed),
      input.actorId ?? null,
      input.actorKind ?? 'tenant_member',
      input.candidateId ?? null,
    );
    return historyRows[0];
  }

  async unmerge(historyId: string, tenantId: string, unmergedBy: string) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM contact_merge_history WHERE id = $1 AND tenant_id = $2`,
      historyId, tenantId,
    );
    if (!rows.length) throw new NotFoundException('Merge history record not found');
    const hist = rows[0];
    if (hist['unmerged_at']) throw new BadRequestException('Already unmerged');

    const snapshot = hist['absorbed_snapshot'] as Record<string, unknown>;

    // Restore the absorbed contact from snapshot
    await this.prisma.$executeRawUnsafe(
      `UPDATE contacts SET deleted_at = NULL WHERE id = $1`,
      hist['absorbed_id'],
    );

    // Reparent messages back (best effort — only messages that were migrated)
    await this.prisma.$executeRawUnsafe(
      `UPDATE messages SET contact_id = $1
       WHERE contact_id = $2 AND created_at >= $3`,
      hist['absorbed_id'],
      hist['canonical_id'],
      hist['merged_at'],
    );

    await this.prisma.$executeRawUnsafe(
      `UPDATE contact_merge_history
       SET unmerged_at = now(), unmerged_by = $2
       WHERE id = $1`,
      historyId, unmergedBy,
    );

    return { ...hist, unmergedAt: new Date().toISOString(), snapshot };
  }

  // ---------- History ------------------------------------------------------

  listHistory(tenantId: string, contactId: string) {
    return this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM contact_merge_history
       WHERE tenant_id = $1 AND (canonical_id = $2 OR absorbed_id = $2)
       ORDER BY merged_at DESC`,
      tenantId, contactId,
    );
  }

  // ---------- Dedup worker (scan + score) ----------------------------------

  async runScan(tenantId: string): Promise<{ scanned: number; candidates: number }> {
    // Email-exact matches — most reliable signal
    const emailPairs = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT
         LEAST(a.id, b.id) AS id_a,
         GREATEST(a.id, b.id) AS id_b,
         0.95 AS score,
         ARRAY['EMAIL_EXACT'] AS conditions
       FROM contacts a
       JOIN contacts b ON LOWER(a.email) = LOWER(b.email)
         AND a.id != b.id
         AND b.deleted_at IS NULL
       WHERE a.tenant_id = $1 AND a.deleted_at IS NULL AND a.email IS NOT NULL
       LIMIT 500`,
      tenantId,
    );

    // Phone-exact matches
    const phonePairs = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT
         LEAST(a.id, b.id) AS id_a,
         GREATEST(a.id, b.id) AS id_b,
         0.90 AS score,
         ARRAY['PHONE_EXACT'] AS conditions
       FROM contacts a
       JOIN contacts b ON a.phone_e164 = b.phone_e164
         AND a.id != b.id AND b.deleted_at IS NULL
       WHERE a.tenant_id = $1 AND a.deleted_at IS NULL AND a.phone_e164 IS NOT NULL
       LIMIT 500`,
      tenantId,
    );

    const allPairs = [...emailPairs, ...phonePairs];
    let inserted = 0;
    for (const pair of allPairs) {
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO contact_merge_candidates
           (tenant_id, contact_id_a, contact_id_b, score, matched_conditions)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (contact_id_a, contact_id_b) DO NOTHING`,
        tenantId, pair['id_a'], pair['id_b'], pair['score'], pair['conditions'],
      );
      inserted++;
    }

    return { scanned: allPairs.length, candidates: inserted };
  }

  // Narrower scan: emit merge candidates only for pairs involving one
  // specific contact. Called inline after ContactService.upsert as a
  // best-effort fanout so a fresh duplicate is surfaced in the merge-
  // review queue without waiting for the next tenant-wide runScan().
  // Cost: two indexed point lookups; safe on the hot path.
  async findCandidatesForContact(
    tenantId: string,
    contactId: string,
  ): Promise<{ candidates: number }> {
    const pairs = await this.prisma.$queryRawUnsafe<Row[]>(
      `WITH target AS (
         SELECT id, email, phone_e164 FROM contacts
         WHERE id = $2 AND tenant_id = $1 AND deleted_at IS NULL
       )
       SELECT
         LEAST(t.id, b.id)    AS id_a,
         GREATEST(t.id, b.id) AS id_b,
         CASE
           WHEN LOWER(t.email) = LOWER(b.email) THEN 0.95
           ELSE 0.90
         END AS score,
         CASE
           WHEN LOWER(t.email) = LOWER(b.email) THEN ARRAY['EMAIL_EXACT']
           ELSE ARRAY['PHONE_EXACT']
         END AS conditions
       FROM target t
       JOIN contacts b
         ON b.id != t.id
         AND b.tenant_id = $1
         AND b.deleted_at IS NULL
         AND (
           (t.email IS NOT NULL AND LOWER(t.email) = LOWER(b.email))
           OR (t.phone_e164 IS NOT NULL AND t.phone_e164 = b.phone_e164)
         )
       LIMIT 50`,
      tenantId,
      contactId,
    );
    let inserted = 0;
    for (const pair of pairs) {
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO contact_merge_candidates
           (tenant_id, contact_id_a, contact_id_b, score, matched_conditions)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (contact_id_a, contact_id_b) DO NOTHING`,
        tenantId, pair['id_a'], pair['id_b'], pair['score'], pair['conditions'],
      );
      inserted++;
    }
    return { candidates: inserted };
  }
}
