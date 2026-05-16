import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';
import { Audit } from '../audit/audit.interceptor.js';

@Injectable()
export class ConsentService {
  constructor(private readonly prisma: PrismaService) {}

  // ── Definitions ───────────────────────────────────────────────────────────

  async listDefinitions(projectId: string) {
    return this.prisma.$queryRawUnsafe<any[]>(
      `SELECT id, name, channel, purpose, legal_basis, version, is_current, locale, created_at
         FROM consent_definitions WHERE project_id = $1
        ORDER BY name, version DESC`,
      projectId,
    );
  }

  async createDefinition(projectId: string, input: {
    name: string; channel: string; purpose: string; description: string;
    legalBasis?: string; locale?: string;
  }) {
    const [existing] = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT MAX(version) AS max_v FROM consent_definitions
        WHERE project_id = $1 AND name = $2`, projectId, input.name,
    );
    const version = (existing?.max_v ?? 0) + 1;
    if (version > 1) {
      await this.prisma.$executeRawUnsafe(
        `UPDATE consent_definitions SET is_current = false
          WHERE project_id = $1 AND name = $2`, projectId, input.name,
      );
    }
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `INSERT INTO consent_definitions
         (project_id, name, channel, purpose, description, legal_basis, version, locale)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      projectId, input.name, input.channel, input.purpose, input.description,
      input.legalBasis ?? 'CONSENT', version, input.locale ?? 'en',
    );
    return row;
  }

  // ── Consent records ───────────────────────────────────────────────────────

  async hasConsent(projectId: string, contactId: string, definitionId: string): Promise<boolean> {
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT consent_given FROM consent_state
        WHERE project_id = $1 AND contact_id = $2 AND definition_id = $3`,
      projectId, contactId, definitionId,
    );
    return row?.consent_given ?? false;
  }

  async hasConsentByName(projectId: string, contactId: string, definitionName: string): Promise<boolean> {
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT cs.consent_given
         FROM consent_state cs
         JOIN consent_definitions cd ON cd.id = cs.definition_id
        WHERE cs.project_id = $1 AND cs.contact_id = $2
          AND cd.name = $3 AND cd.is_current = true`,
      projectId, contactId, definitionName,
    );
    return row?.consent_given ?? false;
  }

  @Audit('consent.record', { resourceType: 'Contact' })
  async record(projectId: string, contactId: string, input: {
    definitionId: string; action: 'GRANT' | 'REVOKE' | 'WITHDRAW' | 'EXPIRE';
    channel?: string; ipAddressRaw?: string; userAgent?: string;
    captureUrl?: string; formId?: string; occurredAt?: Date; expiresAt?: Date;
  }) {
    const [def] = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT id FROM consent_definitions WHERE id = $1`, input.definitionId,
    );
    if (!def) throw new NotFoundException('Consent definition not found');

    const consentGiven = input.action === 'GRANT';
    const ts = (input.occurredAt ?? new Date()).toISOString();
    const proofInput = `${contactId}:${input.definitionId}:${ts}:${input.ipAddressRaw ?? ''}`;
    const proofHash = crypto.createHash('sha256').update(proofInput).digest('hex');
    const ipEnc = input.ipAddressRaw
      ? Buffer.from(input.ipAddressRaw, 'utf8') // real impl: AES-GCM encrypt
      : null;

    const [record] = await this.prisma.$queryRawUnsafe<any[]>(
      `INSERT INTO consent_records
         (project_id, contact_id, definition_id, action, consent_given, channel,
          ip_address_enc, user_agent, capture_url, form_id, proof_hash, occurred_at, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       RETURNING id, action, consent_given, occurred_at`,
      projectId, contactId, input.definitionId, input.action, consentGiven,
      input.channel ?? null, ipEnc, input.userAgent ?? null,
      input.captureUrl ?? null, input.formId ?? null, proofHash,
      input.occurredAt ?? new Date(), input.expiresAt ?? null,
    );

    // Upsert current state
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO consent_state
         (project_id, contact_id, definition_id, consent_given, last_record_id)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (project_id, contact_id, definition_id) DO UPDATE
         SET consent_given  = EXCLUDED.consent_given,
             last_record_id = EXCLUDED.last_record_id,
             updated_at     = now()`,
      projectId, contactId, input.definitionId, consentGiven, record.id,
    );
    return record;
  }

  async getHistory(projectId: string, contactId: string, definitionId?: string) {
    return this.prisma.$queryRawUnsafe<any[]>(
      `SELECT r.id, r.action, r.consent_given, r.channel, r.capture_url,
              r.occurred_at, r.expires_at, d.name AS definition_name
         FROM consent_records r
         JOIN consent_definitions d ON d.id = r.definition_id
        WHERE r.project_id = $1
          AND r.contact_id = $2
          AND ($3::uuid IS NULL OR r.definition_id = $3::uuid)
        ORDER BY r.occurred_at DESC`,
      projectId, contactId, definitionId ?? null,
    );
  }

  async getAllConsents(projectId: string, contactId: string) {
    return this.prisma.$queryRawUnsafe<any[]>(
      `SELECT cs.consent_given, cs.updated_at,
              cd.name, cd.channel, cd.purpose, cd.legal_basis, cd.version
         FROM consent_state cs
         JOIN consent_definitions cd ON cd.id = cs.definition_id
        WHERE cs.project_id = $1 AND cs.contact_id = $2`,
      projectId, contactId,
    );
  }

  // ── Bulk operations ───────────────────────────────────────────────────────

  async revokeAll(projectId: string, contactId: string, reason = 'WITHDRAW') {
    const defs = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT definition_id FROM consent_state
        WHERE project_id = $1 AND contact_id = $2 AND consent_given = true`,
      projectId, contactId,
    );
    for (const d of defs) {
      await this.record(projectId, contactId, {
        definitionId: d.definition_id, action: 'WITHDRAW',
      });
    }
    return { revoked: defs.length };
  }

  async sweepExpiredConsents() {
    const expired = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT r.project_id, r.contact_id, r.definition_id
         FROM consent_records r
         JOIN consent_state cs
           ON cs.project_id = r.project_id
          AND cs.contact_id = r.contact_id
          AND cs.definition_id = r.definition_id
          AND cs.last_record_id = r.id
        WHERE r.expires_at IS NOT NULL AND r.expires_at < now()
          AND cs.consent_given = true
        LIMIT 200`,
    );
    for (const e of expired) {
      await this.record(e.project_id, e.contact_id, {
        definitionId: e.definition_id, action: 'EXPIRE',
      });
    }
    return { expired: expired.length };
  }
}
