// Data Subject Rights (DSR) — GDPR Articles 15 (access/export), 16
// (rectification), 17 (erasure), 18 (restriction), 21 (objection).
//
// We treat the operator as the requester. The end-user proves identity to
// the operator out-of-band; this service trusts the operator's call.
//
//   • EXPORT  — assemble every record about the subject and package a JSON
//                bundle. Bundles are written to disk/S3 and a URL is returned.
//   • DELETE  — purge PII from contacts + messages + suppression; leave an
//                audit-only stub on the DSR row.
//   • RECTIFY — partial UPDATE on the Contact row.
//   • RESTRICT/OBJECT — mark contact unsubscribed + insert suppression_entries.

import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';
import { ConsentService } from '../consent/consent.service.js';

type Kind = 'EXPORT' | 'DELETE' | 'RECTIFY' | 'RESTRICT' | 'OBJECT';
type SubjectKind = 'EMAIL' | 'PHONE' | 'EXTERNAL_ID';

export interface DsrCreateInput {
  tenantId: string;
  projectId?: string | null;
  kind: Kind;
  subjectId: string;
  subjectKind: SubjectKind;
  requestedBy: string;
  rectifyPatch?: Partial<{
    firstName: string;
    lastName: string;
    email: string;
    phoneE164: string;
    locale: string;
    timezone: string;
  }>;
}

export interface DsrRow {
  id: string;
  tenantId: string;
  projectId: string | null;
  kind: Kind;
  subjectId: string;
  subjectKind: SubjectKind;
  status: 'PENDING' | 'IN_PROGRESS' | 'COMPLETED' | 'REJECTED';
  bundleUrl: string | null;
  summaryJson: Record<string, number> | null;
  createdAt: string;
  completedAt: string | null;
  rejectionReason: string | null;
}

type RawDsrRow = {
  id: string;
  tenant_id: string;
  project_id: string | null;
  kind: Kind;
  subject_id: string;
  subject_kind: SubjectKind;
  status: DsrRow['status'];
  bundle_url: string | null;
  summary_json: Record<string, number> | null;
  created_at: Date;
  completed_at: Date | null;
  rejection_reason: string | null;
};

@Injectable()
export class DsrService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly consent: ConsentService,
  ) {}

  async create(input: DsrCreateInput): Promise<DsrRow> {
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO dsr_requests
        (id, tenant_id, project_id, kind, subject_id, subject_kind, requested_by, status)
       VALUES ($1::uuid,$2::uuid,$3::uuid,$4,$5,$6,$7::uuid,'PENDING')`,
      id,
      input.tenantId,
      input.projectId ?? null,
      input.kind,
      input.subjectId,
      input.subjectKind,
      input.requestedBy,
    );

    try {
      const summary = await this.execute(input);
      const bundleUrl =
        input.kind === 'EXPORT'
          ? await this.persistBundle(id, input.tenantId, summary.bundle ?? {})
          : null;
      await this.prisma.$executeRawUnsafe(
        `UPDATE dsr_requests
         SET status = 'COMPLETED',
             completed_at = now(),
             started_at = COALESCE(started_at, now()),
             bundle_url = $1,
             summary_json = $2::jsonb
         WHERE id = $3::uuid`,
        bundleUrl,
        JSON.stringify(summary.counts),
        id,
      );
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      await this.prisma.$executeRawUnsafe(
        `UPDATE dsr_requests SET status = 'REJECTED', rejection_reason = $1 WHERE id = $2::uuid`,
        reason,
        id,
      );
      throw err;
    }

    return this.get(input.tenantId, id);
  }

  async list(tenantId: string, opts: { status?: string; limit?: number } = {}): Promise<DsrRow[]> {
    const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
    const params: unknown[] = [tenantId, limit];
    let statusFilter = '';
    if (opts.status) {
      params.push(opts.status);
      statusFilter = `AND status = $${params.length}`;
    }
    const rows = await this.prisma.$queryRawUnsafe<RawDsrRow[]>(
      `SELECT id, tenant_id, project_id, kind, subject_id, subject_kind, status,
              bundle_url, summary_json, created_at, completed_at, rejection_reason
       FROM dsr_requests
       WHERE tenant_id = $1::uuid ${statusFilter}
       ORDER BY created_at DESC
       LIMIT $2`,
      ...params,
    );
    return rows.map(this.toRow);
  }

  async get(tenantId: string, id: string): Promise<DsrRow> {
    const [row] = await this.prisma.$queryRawUnsafe<RawDsrRow[]>(
      `SELECT id, tenant_id, project_id, kind, subject_id, subject_kind, status,
              bundle_url, summary_json, created_at, completed_at, rejection_reason
       FROM dsr_requests
       WHERE tenant_id = $1::uuid AND id = $2::uuid
       LIMIT 1`,
      tenantId,
      id,
    );
    if (!row) throw new NotFoundException('DSR request not found');
    return this.toRow(row);
  }

  // ---------- Execution ---------------------------------------------------

  private async execute(
    input: DsrCreateInput,
  ): Promise<{ counts: Record<string, number>; bundle?: Record<string, unknown> }> {
    const { sql: cWhere, params: cParams } = this.contactWhereSql(input);
    const { sql: mWhere, params: mParams } = this.messageWhereSql(input);

    if (input.kind === 'EXPORT') {
      const [contacts, messages, suppression] = await Promise.all([
        this.prisma.$queryRawUnsafe<unknown[]>(
          `SELECT * FROM contacts WHERE ${cWhere}`,
          ...cParams,
        ),
        this.prisma.$queryRawUnsafe<unknown[]>(
          `SELECT * FROM messages WHERE ${mWhere} ORDER BY created_at DESC LIMIT 5000`,
          ...mParams,
        ),
        this.prisma.$queryRawUnsafe<unknown[]>(
          `SELECT * FROM suppression_entries
           WHERE tenant_id = $1 AND lower(identifier) = lower($2) AND removed_at IS NULL`,
          input.tenantId,
          input.subjectId,
        ),
      ]);
      return {
        counts: { contacts: contacts.length, messages: messages.length, suppression: suppression.length },
        bundle: {
          generatedAt: new Date().toISOString(),
          subject: { kind: input.subjectKind, id: input.subjectId },
          contacts,
          messages,
          suppression,
        },
      };
    }

    if (input.kind === 'DELETE') {
      const counts: Record<string, number> = {};

      // Redact message PII before deleting contacts (FK constraint).
      const [msgResult] = await this.prisma.$queryRawUnsafe<[{ count: string }]>(
        `WITH updated AS (
           UPDATE messages
           SET payload_json    = '{"redacted":true}'::jsonb,
               rendered_json   = '{"redacted":true}'::jsonb,
               to_identifier   = NULL,
               from_identifier = NULL,
               updated_at      = now()
           WHERE ${mWhere}
           RETURNING id
         ) SELECT COUNT(*) AS count FROM updated`,
        ...mParams,
      );
      counts.messages = Number(msgResult.count);

      const [contactResult] = await this.prisma.$queryRawUnsafe<[{ count: string }]>(
        `WITH deleted AS (
           DELETE FROM contacts WHERE ${cWhere} RETURNING id
         ) SELECT COUNT(*) AS count FROM deleted`,
        ...cParams,
      );
      counts.contacts = Number(contactResult.count);

      const [supResult] = await this.prisma.$queryRawUnsafe<[{ count: string }]>(
        `WITH deleted AS (
           DELETE FROM suppression_entries
           WHERE tenant_id = $1 AND lower(identifier) = lower($2)
           RETURNING id
         ) SELECT COUNT(*) AS count FROM deleted`,
        input.tenantId,
        input.subjectId,
      );
      counts.suppression = Number(supResult.count);

      // Best-effort consent revocation: resolve contact ids matching the
      // subject (pre-deletion lookup would be empty post-DELETE, so we run it
      // here against the just-deleted ids via a CTE-less re-query is not
      // possible; instead resolve by identifier in consent_grants directly).
      try {
        const projectId = input.projectId ?? input.tenantId;
        const contactRows = await this.prisma.$queryRawUnsafe<{ contact_id: string }[]>(
          `SELECT DISTINCT contact_id FROM consent_grants
           WHERE tenant_id = $1::uuid
             AND lower(identifier) = lower($2)
             AND contact_id IS NOT NULL`,
          input.tenantId,
          input.subjectId,
        ).catch(() => [] as { contact_id: string }[]);
        for (const { contact_id } of contactRows) {
          await this.consent
            .revokeAll(projectId, contact_id, `DSR_${input.kind}`)
            .catch(() => undefined);
        }
      } catch {
        // best-effort; suppression-entries already cover operational deny
      }

      return { counts };
    }

    if (input.kind === 'RECTIFY') {
      if (!input.rectifyPatch) throw new BadRequestException('rectifyPatch is required for RECTIFY');
      const p = input.rectifyPatch;
      const sets: string[] = ['updated_at = now()'];
      const params: unknown[] = [...cParams];
      const push = (col: string, val: unknown) => { params.push(val); sets.push(`${col} = $${params.length}`); };
      if (p.firstName !== undefined) push('first_name', p.firstName);
      if (p.lastName !== undefined) push('last_name', p.lastName);
      if (p.email !== undefined) push('email', p.email);
      if (p.phoneE164 !== undefined) push('phone_e164', p.phoneE164);
      if (p.locale !== undefined) push('locale', p.locale);
      if (p.timezone !== undefined) push('timezone', p.timezone);

      const [result] = await this.prisma.$queryRawUnsafe<[{ count: string }]>(
        `WITH updated AS (
           UPDATE contacts SET ${sets.join(',')} WHERE ${cWhere} RETURNING id
         ) SELECT COUNT(*) AS count FROM updated`,
        ...params,
      );
      return { counts: { contacts: Number(result.count) } };
    }

    if (input.kind === 'RESTRICT' || input.kind === 'OBJECT') {
      const [result] = await this.prisma.$queryRawUnsafe<[{ count: string }]>(
        `WITH updated AS (
           UPDATE contacts
           SET unsubscribed = TRUE,
               unsubscribed_at = COALESCE(unsubscribed_at, now()),
               attributes = attributes || $${cParams.length + 1}::jsonb,
               updated_at = now()
           WHERE ${cWhere}
           RETURNING id
         ) SELECT COUNT(*) AS count FROM updated`,
        ...cParams,
        JSON.stringify({ optOutReason: input.kind }),
      );

      // Upsert a suppression entry per channel so dispatchers refuse new sends.
      const projectId = input.projectId ?? input.tenantId; // fallback for tenant-wide DSR
      const channels = ['EMAIL', 'SMS', 'WHATSAPP', 'PUSH', 'VOICE'] as const;
      for (const channel of channels) {
        await this.prisma.$executeRawUnsafe(
          `INSERT INTO suppression_entries
             (tenant_id, project_id, channel, identifier, reason, source)
           VALUES ($1,$2,$3,$4,'COMPLIANCE','DSR')
           ON CONFLICT (tenant_id, project_id, channel, lower(identifier))
             WHERE removed_at IS NULL
           DO UPDATE SET reason = EXCLUDED.reason`,
          input.tenantId,
          projectId,
          channel,
          input.subjectId,
        ).catch(() => {
          // swallow — suppression is best-effort when project_id is null
        });
      }

      // Best-effort consent revocation alongside suppression.
      try {
        const contactRows = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
          `SELECT id FROM contacts WHERE ${cWhere}`,
          ...cParams,
        ).catch(() => [] as { id: string }[]);
        for (const { id } of contactRows) {
          await this.consent
            .revokeAll(projectId, id, `DSR_${input.kind}`)
            .catch(() => undefined);
        }
      } catch {
        // best-effort; suppression-entries already cover operational deny
      }

      return { counts: { contacts: Number(result.count) } };
    }

    throw new BadRequestException(`unknown DSR kind: ${input.kind}`);
  }

  // ---------- SQL WHERE builders ------------------------------------------

  private contactWhereSql(input: DsrCreateInput): { sql: string; params: unknown[] } {
    const params: unknown[] = [input.tenantId];
    const parts = ['tenant_id = $1'];
    if (input.projectId) { params.push(input.projectId); parts.push(`project_id = $${params.length}`); }
    const col = input.subjectKind === 'EMAIL' ? 'email'
      : input.subjectKind === 'PHONE' ? 'phone_e164' : 'external_id';
    params.push(input.subjectId);
    parts.push(`${col} = $${params.length}`);
    return { sql: parts.join(' AND '), params };
  }

  private messageWhereSql(input: DsrCreateInput): { sql: string; params: unknown[] } {
    const params: unknown[] = [input.tenantId, input.subjectId];
    const parts = ['tenant_id = $1', 'to_identifier = $2'];
    if (input.projectId) { params.push(input.projectId); parts.push(`project_id = $${params.length}`); }
    return { sql: parts.join(' AND '), params };
  }

  private async persistBundle(
    requestId: string,
    tenantId: string,
    bundle: Record<string, unknown>,
  ): Promise<string> {
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const dir = process.env.DSR_BUNDLE_DIR ?? '/tmp/com0-dsr';
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, `${tenantId}-${requestId}.json`);
    await fs.writeFile(file, JSON.stringify(bundle, null, 2));
    return `file://${file}`;
  }

  private toRow(r: RawDsrRow): DsrRow {
    return {
      id: r.id,
      tenantId: r.tenant_id,
      projectId: r.project_id,
      kind: r.kind,
      subjectId: r.subject_id,
      subjectKind: r.subject_kind,
      status: r.status,
      bundleUrl: r.bundle_url,
      summaryJson: r.summary_json,
      createdAt: r.created_at.toISOString(),
      completedAt: r.completed_at?.toISOString() ?? null,
      rejectionReason: r.rejection_reason,
    };
  }
}
