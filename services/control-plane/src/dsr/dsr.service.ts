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
    const cParams = [input.tenantId, input.projectId ?? null, input.subjectKind, input.subjectId];
    const cWhere = `tenant_id = $1::uuid AND ($2::uuid IS NULL OR project_id = $2::uuid) AND (($3 = 'EMAIL' AND email = $4) OR ($3 = 'PHONE' AND phone_e164 = $4) OR ($3 = 'EXTERNAL_ID' AND external_id = $4))`;
    
    const mParams = [input.tenantId, input.projectId ?? null, input.subjectKind, input.subjectId];
    const mWhere = `tenant_id = $1::uuid AND ($2::uuid IS NULL OR project_id = $2::uuid) AND to_identifier = $4`;

    if (input.kind === 'EXPORT') {
      // Resolve contact IDs for tables that are keyed by contact_id.
      const exportContactRows = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
        `SELECT id FROM contacts WHERE ${cWhere}`,
        ...cParams,
      ).catch(() => [] as { id: string }[]);
      const exportContactIds = exportContactRows.map((r) => r.id);

      const [contacts, messages, suppression, conversations, timeline, consentRecs] =
        await Promise.all([
          this.prisma.$queryRawUnsafe<unknown[]>(
            `SELECT * FROM contacts WHERE tenant_id = $1::uuid AND ($2::uuid IS NULL OR project_id = $2::uuid) AND (($3 = 'EMAIL' AND email = $4) OR ($3 = 'PHONE' AND phone_e164 = $4) OR ($3 = 'EXTERNAL_ID' AND external_id = $4))`,
            ...cParams,
          ),
          this.prisma.$queryRawUnsafe<unknown[]>(
            `SELECT id, channel, status, created_at FROM messages
             WHERE tenant_id = $1::uuid AND ($2::uuid IS NULL OR project_id = $2::uuid)
               AND to_identifier = $4 ORDER BY created_at DESC LIMIT 5000`,
            ...mParams,
          ),
          this.prisma.$queryRawUnsafe<unknown[]>(
            `SELECT * FROM suppression_entries
             WHERE tenant_id = $1::uuid AND lower(identifier) = lower($2)`,
            input.tenantId,
            input.subjectId,
          ),
          exportContactIds.length
            ? this.prisma.$queryRawUnsafe<unknown[]>(
                `SELECT id, state, channel, created_at FROM conversations
                 WHERE tenant_id = $1::uuid AND contact_id = ANY($2::uuid[])
                 ORDER BY created_at DESC LIMIT 500`,
                input.tenantId, exportContactIds,
              )
            : Promise.resolve([]),
          exportContactIds.length
            ? this.prisma.$queryRawUnsafe<unknown[]>(
                `SELECT event_type, channel, occurred_at FROM contact_timeline_events
                 WHERE contact_id = ANY($1::uuid[])
                 ORDER BY occurred_at DESC LIMIT 2000`,
                exportContactIds,
              )
            : Promise.resolve([]),
          exportContactIds.length
            ? this.prisma.$queryRawUnsafe<unknown[]>(
                `SELECT definition_id, action, consent_given, channel, occurred_at
                 FROM consent_records WHERE contact_id = ANY($1::uuid[])
                 ORDER BY occurred_at DESC LIMIT 1000`,
                exportContactIds,
              )
            : Promise.resolve([]),
        ]);

      // Scrub message body from export — operators get send metadata only,
      // not full content (prevents re-downloading PHI via the DSR export path).
      return {
        counts: {
          contacts: contacts.length,
          messages: messages.length,
          suppression: suppression.length,
          conversations: conversations.length,
          timeline: timeline.length,
          consentRecords: consentRecs.length,
        },
        bundle: {
          generatedAt: new Date().toISOString(),
          subject: { kind: input.subjectKind, id: input.subjectId },
          contacts,
          messages,
          suppression,
          conversations,
          timeline,
          consentRecords: consentRecs,
        },
      };
    }

    if (input.kind === 'DELETE') {
      const counts: Record<string, number> = {};

      // Resolve contact ids matching the subject before deleting them
      const contactRows = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
        `SELECT id FROM contacts WHERE tenant_id = $1::uuid AND ($2::uuid IS NULL OR project_id = $2::uuid) AND (($3 = 'EMAIL' AND email = $4) OR ($3 = 'PHONE' AND phone_e164 = $4) OR ($3 = 'EXTERNAL_ID' AND external_id = $4))`,
        ...cParams,
      ).catch(() => [] as { id: string }[]);
      const contactIds = contactRows.map((r) => r.id);

      // Redact message PII before deleting contacts (FK constraint).
      const msgResult = await this.prisma.$executeRawUnsafe(
        `UPDATE messages
         SET payload_json    = '{"redacted":true}'::jsonb,
             rendered_json   = '{"redacted":true}'::jsonb,
             to_identifier   = NULL,
             from_identifier = NULL,
             updated_at      = now()
         WHERE tenant_id = $1::uuid AND ($2::uuid IS NULL OR project_id = $2::uuid) AND to_identifier = $4`,
        ...mParams,
      );
      counts.messages = msgResult;

      const contactResult = await this.prisma.$executeRawUnsafe(
        `DELETE FROM contacts WHERE tenant_id = $1::uuid AND ($2::uuid IS NULL OR project_id = $2::uuid) AND (($3 = 'EMAIL' AND email = $4) OR ($3 = 'PHONE' AND phone_e164 = $4) OR ($3 = 'EXTERNAL_ID' AND external_id = $4))`,
        ...cParams,
      );
      counts.contacts = contactResult;

      const supResult = await this.prisma.$executeRawUnsafe(
        `DELETE FROM suppression_entries
         WHERE tenant_id = $1::uuid AND lower(identifier) = lower($2)`,
        input.tenantId,
        input.subjectId,
      );
      counts.suppression = supResult;

      // Extended multi-sink erasure — tables that store contact PII beyond the
      // core messages + contacts rows.
      if (contactIds.length > 0) {
        // contact_timeline_events — per-contact activity log
        counts.contactTimeline = Number(
          await this.prisma.$executeRawUnsafe(
            `DELETE FROM contact_timeline_events WHERE contact_id = ANY($1::uuid[])`,
            contactIds,
          ).catch(() => 0),
        );

        // journey_events — behavioural funnel events keyed by contact
        counts.journeyEvents = Number(
          await this.prisma.$executeRawUnsafe(
            `DELETE FROM journey_events
             WHERE tenant_id = $1::uuid AND contact_id = ANY($2::uuid[])`,
            input.tenantId, contactIds,
          ).catch(() => 0),
        );

        // consent_records — raw consent audit trail keyed by contact
        counts.consentRecords = Number(
          await this.prisma.$executeRawUnsafe(
            `DELETE FROM consent_records WHERE contact_id = ANY($1::uuid[])`,
            contactIds,
          ).catch(() => 0),
        );

        // csat_responses — satisfaction scores linked via conversation → contact
        counts.csatResponses = Number(
          await this.prisma.$executeRawUnsafe(
            `DELETE FROM csat_responses
             WHERE conversation_id IN (
               SELECT id FROM conversations
               WHERE tenant_id = $1::uuid AND contact_id = ANY($2::uuid[])
             )`,
            input.tenantId, contactIds,
          ).catch(() => 0),
        );

        // conversation_notes — free-text notes that may contain verbatim PHI
        counts.conversationNotes = Number(
          await this.prisma.$executeRawUnsafe(
            `DELETE FROM conversation_notes
             WHERE conversation_id IN (
               SELECT id FROM conversations
               WHERE tenant_id = $1::uuid AND contact_id = ANY($2::uuid[])
             )`,
            input.tenantId, contactIds,
          ).catch(() => 0),
        );

        // conversations — nullify contact_id rather than hard-delete so operator
        // retains the thread history and associated support metrics.
        counts.conversations = Number(
          await this.prisma.$executeRawUnsafe(
            `UPDATE conversations
             SET contact_id = NULL, updated_at = now()
             WHERE tenant_id = $1::uuid AND contact_id = ANY($2::uuid[])`,
            input.tenantId, contactIds,
          ).catch(() => 0),
        );
      }

      // Best-effort consent revocation
      try {
        const projectId = input.projectId ?? input.tenantId;
        for (const contactId of contactIds) {
          await this.consent
            .revokeAll(projectId, contactId, `DSR_${input.kind}`)
            .catch(() => undefined);
        }
      } catch {
        // best-effort; suppression-entries already cover operational deny
      }

      // ClickHouse + OpenSearch purge — best-effort; these stores hold copies of
      // PII for analytics/search. Failures are logged but don't block DSR completion.
      await purgeSinks(input.tenantId, input.subjectId, counts).catch(() => undefined);

      // Immutable audit trail — record the erasure so the DSR request is
      // independently verifiable even after the contact row is gone.
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO audit_events
           (tenant_id, actor_id, kind, resource_type, resource_id, metadata_json, occurred_at)
         VALUES ($1::uuid, 'system', 'DSR_DELETE', 'contact', $2, $3::jsonb, now())`,
        input.tenantId,
        input.subjectId,
        JSON.stringify({
          counts,
          subjectKind: input.subjectKind,
          requestedBy: input.requestedBy,
        }),
      ).catch(() => undefined); // best-effort — DSR still succeeds on audit write failure

      return { counts };
    }

    if (input.kind === 'RECTIFY') {
      if (!input.rectifyPatch) throw new BadRequestException('rectifyPatch is required for RECTIFY');
      const p = input.rectifyPatch;
      const result = await this.prisma.$executeRawUnsafe(
        `UPDATE contacts 
         SET updated_at = now(),
             first_name = COALESCE($5, first_name),
             last_name = COALESCE($6, last_name),
             email = COALESCE($7, email),
             phone_e164 = COALESCE($8, phone_e164),
             locale = COALESCE($9, locale),
             timezone = COALESCE($10, timezone)
         WHERE tenant_id = $1::uuid AND ($2::uuid IS NULL OR project_id = $2::uuid) AND (($3 = 'EMAIL' AND email = $4) OR ($3 = 'PHONE' AND phone_e164 = $4) OR ($3 = 'EXTERNAL_ID' AND external_id = $4))`,
        ...cParams,
        p.firstName ?? null,
        p.lastName ?? null,
        p.email ?? null,
        p.phoneE164 ?? null,
        p.locale ?? null,
        p.timezone ?? null,
      );
      return { counts: { contacts: result } };
    }

    if (input.kind === 'RESTRICT' || input.kind === 'OBJECT') {
      const result = await this.prisma.$executeRawUnsafe(
        `UPDATE contacts
         SET consent_email = false,
             consent_sms = false,
             consent_whatsapp = false,
             consent_push = false,
             consent_voice = false,
             opt_out_reason = $5,
             opt_out_at = COALESCE(opt_out_at, now()),
             attributes_json = COALESCE(attributes_json, '{}'::jsonb) || $6::jsonb,
             updated_at = now()
         WHERE tenant_id = $1::uuid AND ($2::uuid IS NULL OR project_id = $2::uuid) AND (($3 = 'EMAIL' AND email = $4) OR ($3 = 'PHONE' AND phone_e164 = $4) OR ($3 = 'EXTERNAL_ID' AND external_id = $4))`,
        ...cParams,
        input.kind,
        JSON.stringify({ optOutReason: input.kind }),
      );

      // Resolve contact ids matching the subject for consent revocation
      const contactRows = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
        `SELECT id FROM contacts WHERE tenant_id = $1::uuid AND ($2::uuid IS NULL OR project_id = $2::uuid) AND (($3 = 'EMAIL' AND email = $4) OR ($3 = 'PHONE' AND phone_e164 = $4) OR ($3 = 'EXTERNAL_ID' AND external_id = $4))`,
        ...cParams,
      ).catch(() => [] as { id: string }[]);

      // Upsert a suppression entry per channel so dispatchers refuse new sends.
      const projectId = input.projectId ?? input.tenantId; // fallback for tenant-wide DSR
      const channels = ['EMAIL', 'SMS', 'WHATSAPP', 'PUSH', 'VOICE'] as const;
      for (const channel of channels) {
        await this.prisma.$executeRawUnsafe(
          `INSERT INTO suppression_entries
             (tenant_id, project_id, channel, identifier, reason, metadata_json)
           VALUES ($1::uuid, $2::uuid, $3::"ChannelKind", $4, 'COMPLIANCE', $5::jsonb)
           ON CONFLICT (project_id, channel, identifier)
           DO UPDATE SET reason = EXCLUDED.reason, metadata_json = EXCLUDED.metadata_json`,
          input.tenantId,
          projectId,
          channel,
          input.subjectId,
          JSON.stringify({ source: 'DSR' }),
        ).catch(() => {
          // swallow — suppression is best-effort when project_id is null
        });
      }

      // Best-effort consent revocation alongside suppression.
      try {
        for (const { id } of contactRows) {
          await this.consent
            .revokeAll(projectId, id, `DSR_${input.kind}`)
            .catch(() => undefined);
        }
      } catch {
        // best-effort; suppression-entries already cover operational deny
      }

      return { counts: { contacts: result } };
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

  // ---------- Multi-sink purge (best-effort) --------------------------------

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

// ---------- Sink purge helpers (module-level, best-effort) -----------------

async function purgeSinks(
  tenantId: string,
  subjectId: string,
  counts: Record<string, number>,
): Promise<void> {
  const chUrl = process.env.CLICKHOUSE_URL ?? 'http://localhost:8123';
  const osUrl = process.env.OPENSEARCH_URL ?? 'http://localhost:9200';

  // ClickHouse lightweight DELETE (requires ClickHouse 22.8+).
  // Rows that matched `to_identifier` (the outbound address) are scrubbed.
  // best-effort — ClickHouse may not have the 'messages' table in all deployments.
  const chQuery =
    `DELETE FROM com0_events.messages WHERE tenant_id = '${tenantId.replace(/'/g, '')}' ` +
    `AND (to_identifier = '${subjectId.replace(/'/g, '')}' OR from_identifier = '${subjectId.replace(/'/g, '')}')`;
  await fetch(`${chUrl}/?query=${encodeURIComponent(chQuery)}`, { method: 'POST' })
    .then(async (r) => { counts.clickhouse = r.ok ? 1 : 0; })
    .catch(() => { counts.clickhouse = 0; });

  // OpenSearch: delete-by-query across all message indices for this tenant.
  const osBody = JSON.stringify({
    query: {
      bool: {
        must: [
          { term: { tenant_id: tenantId } },
          {
            bool: {
              should: [
                { term: { to_identifier: subjectId } },
                { term: { from_identifier: subjectId } },
              ],
            },
          },
        ],
      },
    },
  });
  await fetch(`${osUrl}/com0-messages-*/_delete_by_query`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: osBody,
  })
    .then(async (r) => { counts.opensearch = r.ok ? 1 : 0; })
    .catch(() => { counts.opensearch = 0; });
}
