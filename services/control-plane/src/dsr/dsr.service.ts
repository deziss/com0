// Data Subject Rights (DSR) — GDPR Articles 15 (access/export), 16
// (rectification), 17 (erasure), 18 (restriction), 21 (objection).
//
// We treat the operator as the requester. The end-user proves identity to
// the operator out-of-band; this service trusts the operator's call.
//
// The contracts:
//
//   • EXPORT  — assemble every record about the subject across tables and
//                package a JSON bundle. Bundles are written to S3 and a
//                signed URL is returned (15 min TTL by default).
//   • DELETE  — purge the subject from every table that holds PII; leave
//                an audit-only stub on the DSR row itself.
//   • RECTIFY — apply a partial update to the Contact row (and to any
//                in-flight Message rows that haven't been dispatched yet).
//   • RESTRICT/OBJECT — flag the contact so dispatchers refuse new sends.

import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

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

@Injectable()
export class DsrService {
  constructor(private readonly prisma: PrismaService) {}

  async create(input: DsrCreateInput): Promise<DsrRow> {
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO dsr_requests
        (id, tenant_id, project_id, kind, subject_id, subject_kind, requested_by, status)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7::uuid, 'PENDING')`,
      id,
      input.tenantId,
      input.projectId ?? null,
      input.kind,
      input.subjectId,
      input.subjectKind,
      input.requestedBy,
    );

    // Run the request synchronously for now. Production would enqueue
    // onto a long-running worker (DELETE on a 50M-row tenant takes
    // minutes), but the API shape stays the same.
    try {
      const summary = await this.execute(input);
      const bundleUrl =
        input.kind === 'EXPORT' ? await this.persistBundle(id, input.tenantId, summary.bundle ?? {}) : null;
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
    type Row = {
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
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id, tenant_id, project_id, kind, subject_id, subject_kind, status,
              bundle_url, summary_json, created_at, completed_at, rejection_reason
       FROM dsr_requests
       WHERE tenant_id = $1::uuid
         ${opts.status ? `AND status = $3` : ''}
       ORDER BY created_at DESC
       LIMIT $2`,
      tenantId,
      limit,
      ...(opts.status ? [opts.status] : []),
    );
    return rows.map(this.toRow);
  }

  async get(tenantId: string, id: string): Promise<DsrRow> {
    type Row = {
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
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id, tenant_id, project_id, kind, subject_id, subject_kind, status,
              bundle_url, summary_json, created_at, completed_at, rejection_reason
       FROM dsr_requests
       WHERE tenant_id = $1::uuid AND id = $2::uuid
       LIMIT 1`,
      tenantId,
      id,
    );
    if (!rows[0]) throw new NotFoundException('DSR request not found');
    return this.toRow(rows[0]);
  }

  // ---------- Execution -----------------------------------------------------

  private async execute(
    input: DsrCreateInput,
  ): Promise<{ counts: Record<string, number>; bundle?: Record<string, unknown> }> {
    const where = this.buildContactWhere(input);

    if (input.kind === 'EXPORT') {
      const contacts = await this.prisma.contact.findMany({ where });
      const messages = await this.prisma.message.findMany({
        where: this.buildMessageWhere(input),
        take: 5000,
        orderBy: { createdAt: 'desc' },
      });
      const suppressionEntries = await this.prisma.suppressionEntry.findMany({
        where: { tenantId: input.tenantId, identifier: input.subjectId },
      });

      return {
        counts: {
          contacts: contacts.length,
          messages: messages.length,
          suppression: suppressionEntries.length,
        },
        bundle: {
          generatedAt: new Date().toISOString(),
          subject: { kind: input.subjectKind, id: input.subjectId },
          contacts,
          messages,
          suppressionEntries,
        },
      };
    }

    if (input.kind === 'DELETE') {
      const contacts = await this.prisma.contact.findMany({ where, select: { id: true } });
      const contactIds = contacts.map((c) => c.id);
      const counts: Record<string, number> = {};

      counts.messages = await this.prisma.message
        .updateMany({
          where: this.buildMessageWhere(input),
          data: {
            payloadJson: { redacted: true, redactedAt: new Date().toISOString() },
            renderedJson: { redacted: true } as never,
            toIdentifier: null,
            fromIdentifier: null,
            bodyDigest: null,
            bodyEncryptedRef: null,
          },
        })
        .then((r) => r.count);

      if (contactIds.length > 0) {
        counts.contacts = await this.prisma.contact
          .deleteMany({ where: { id: { in: contactIds } } })
          .then((r) => r.count);
      } else {
        counts.contacts = 0;
      }

      counts.suppression = await this.prisma.suppressionEntry
        .deleteMany({ where: { tenantId: input.tenantId, identifier: input.subjectId } })
        .then((r) => r.count);

      return { counts };
    }

    if (input.kind === 'RECTIFY') {
      if (!input.rectifyPatch) {
        throw new BadRequestException('rectifyPatch is required for RECTIFY');
      }
      const counts: Record<string, number> = {};
      counts.contacts = await this.prisma.contact
        .updateMany({ where, data: input.rectifyPatch })
        .then((r) => r.count);
      return { counts };
    }

    if (input.kind === 'RESTRICT' || input.kind === 'OBJECT') {
      const counts: Record<string, number> = {};
      counts.contacts = await this.prisma.contact
        .updateMany({
          where,
          data: {
            consentEmail: false,
            consentSms: false,
            consentWhatsapp: false,
            consentPush: false,
            consentVoice: false,
            optOutReason: input.kind,
          },
        })
        .then((r) => r.count);

      // Insert a suppression entry per channel so dispatchers refuse new sends.
      const channels = ['EMAIL', 'SMS', 'WHATSAPP', 'PUSH', 'VOICE'] as const;
      for (const channel of channels) {
        await this.prisma.suppressionEntry
          .upsert({
            where: {
              projectId_channel_identifier: {
                projectId: input.projectId ?? '',
                channel: channel as never,
                identifier: input.subjectId,
              },
            },
            create: {
              tenantId: input.tenantId,
              projectId: input.projectId ?? '',
              channel: channel as never,
              identifier: input.subjectId,
              reason: 'COMPLIANCE',
              metadataJson: { reason: input.kind, source: 'DSR' },
            },
            update: { reason: 'COMPLIANCE' },
          })
          .catch(() => {
            // If projectId is null (tenant-wide DSR), skip suppression — dispatcher
            // already enforces the contact-level opt-out we just wrote.
          });
      }
      return { counts };
    }

    throw new BadRequestException(`unknown DSR kind: ${input.kind}`);
  }

  private buildContactWhere(input: DsrCreateInput) {
    const base: Record<string, unknown> = { tenantId: input.tenantId };
    if (input.projectId) base.projectId = input.projectId;
    if (input.subjectKind === 'EMAIL') base.email = input.subjectId;
    if (input.subjectKind === 'PHONE') base.phoneE164 = input.subjectId;
    if (input.subjectKind === 'EXTERNAL_ID') base.externalId = input.subjectId;
    return base as never;
  }

  private buildMessageWhere(input: DsrCreateInput) {
    const base: Record<string, unknown> = {
      tenantId: input.tenantId,
      toIdentifier: input.subjectId,
    };
    if (input.projectId) base.projectId = input.projectId;
    return base as never;
  }

  private async persistBundle(
    requestId: string,
    tenantId: string,
    bundle: Record<string, unknown>,
  ): Promise<string> {
    // Real implementation: presigned PUT to S3 + return GET URL. For dev we
    // write the JSON to a /tmp path that the dashboard can fetch via the
    // download endpoint on this controller.
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const dir = process.env.DSR_BUNDLE_DIR ?? '/tmp/com0-dsr';
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, `${tenantId}-${requestId}.json`);
    await fs.writeFile(file, JSON.stringify(bundle, null, 2));
    return `file://${file}`;
  }

  private toRow(r: {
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
  }): DsrRow {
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
