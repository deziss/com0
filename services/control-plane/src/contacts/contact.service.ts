import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';
import { Audit } from '../audit/audit.interceptor.js';
import { CustomFieldsService } from '../custom-fields/custom-fields.service.js';
import { ContactDedupService } from '../contact-dedup/contact-dedup.service.js';

export interface UpsertContactInput {
  externalId?: string;
  email?: string;
  phoneE164?: string;
  whatsappE164?: string;
  firstName?: string;
  lastName?: string;
  locale?: string;
  timezone?: string;
  attributes?: Record<string, unknown>;
  consent?: {
    email?: boolean;
    sms?: boolean;
    whatsapp?: boolean;
    push?: boolean;
    voice?: boolean;
  };
}

interface ContactRow {
  id: string;
  tenant_id: string;
  project_id: string;
  external_id: string | null;
  email: string | null;
  phone_e164: string | null;
  whatsapp_e164: string | null;
  first_name: string | null;
  last_name: string | null;
  locale: string | null;
  timezone: string | null;
  attributes_json: unknown;
  consent_email: boolean | null;
  consent_sms: boolean | null;
  consent_whatsapp: boolean | null;
  consent_push: boolean | null;
  consent_voice: boolean | null;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
}

function mapContact(row: ContactRow) {
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    projectId: row.project_id,
    externalId: row.external_id,
    email: row.email,
    phoneE164: row.phone_e164,
    whatsappE164: row.whatsapp_e164,
    firstName: row.first_name,
    lastName: row.last_name,
    locale: row.locale,
    timezone: row.timezone,
    attributes: row.attributes_json,
    consentEmail: row.consent_email,
    consentSms: row.consent_sms,
    consentWhatsapp: row.consent_whatsapp,
    consentPush: row.consent_push,
    consentVoice: row.consent_voice,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

@Injectable()
export class ContactService {
  private readonly log = new Logger(ContactService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly customFields: CustomFieldsService,
    private readonly dedup: ContactDedupService,
  ) {}

  @Audit('contact.upsert', { resourceType: 'Contact' })
  async upsert(tenantId: string, projectId: string, input: UpsertContactInput) {
    // Validate custom-field attributes against the project's schema
    // before any DB write. Required-field omissions and out-of-range
    // values surface as 400 BadRequestException with per-field errors.
    if (input.attributes && Object.keys(input.attributes).length > 0) {
      const verdict = await this.customFields
        .validate({
          tenantId,
          projectId,
          resourceType: 'CONTACT',
          values: input.attributes,
        })
        .catch(() => null);
      if (verdict && !verdict.ok) {
        throw new BadRequestException({
          error: 'custom_field_validation_failed',
          fieldErrors: verdict.errors,
        });
      }
      if (verdict) {
        // Use normalized values (e.g. trimmed strings, parsed dates)
        // so storage shape matches the schema's declared types.
        input = { ...input, attributes: { ...input.attributes, ...verdict.normalized } };
      }
    }
    // Resolution order: externalId > email > phoneE164
    let existing: { id: string } | undefined;
    if (input.externalId) {
      const [row] = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
        `SELECT id FROM contacts
         WHERE project_id = $1::uuid AND external_id = $2 AND deleted_at IS NULL`,
        projectId,
        input.externalId,
      );
      existing = row;
    }
    if (!existing && (input.email || input.phoneE164)) {
      const [row] = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
        `SELECT id FROM contacts
         WHERE project_id = $1::uuid
           AND deleted_at IS NULL
           AND (($2::text IS NOT NULL AND lower(email) = lower($2))
                OR ($3::text IS NOT NULL AND phone_e164 = $3))
         ORDER BY updated_at DESC LIMIT 1`,
        projectId,
        input.email ?? null,
        input.phoneE164 ?? null,
      );
      existing = row;
    }

    if (existing) {
      const [row] = await this.prisma.$queryRawUnsafe<ContactRow[]>(
        `UPDATE contacts
         SET external_id      = COALESCE($2, external_id),
             email            = COALESCE($3, email),
             phone_e164       = COALESCE($4, phone_e164),
             whatsapp_e164    = COALESCE($5, whatsapp_e164),
             first_name       = COALESCE($6, first_name),
             last_name        = COALESCE($7, last_name),
             locale           = COALESCE($8, locale),
             timezone         = COALESCE($9, timezone),
             attributes_json  = CASE WHEN $10::jsonb IS NOT NULL
                                     THEN COALESCE(attributes_json, '{}'::jsonb) || $10::jsonb
                                     ELSE attributes_json END,
             consent_email    = COALESCE($11::boolean, consent_email),
             consent_sms      = COALESCE($12::boolean, consent_sms),
             consent_whatsapp = COALESCE($13::boolean, consent_whatsapp),
             consent_push     = COALESCE($14::boolean, consent_push),
             consent_voice    = COALESCE($15::boolean, consent_voice),
             updated_at       = now()
         WHERE id = $1::uuid AND deleted_at IS NULL
         RETURNING *`,
        existing.id,
        input.externalId ?? null,
        input.email?.toLowerCase() ?? null,
        input.phoneE164 ?? null,
        input.whatsappE164 ?? null,
        input.firstName ?? null,
        input.lastName ?? null,
        input.locale ?? null,
        input.timezone ?? null,
        input.attributes ? JSON.stringify(input.attributes) : null,
        input.consent?.email ?? null,
        input.consent?.sms ?? null,
        input.consent?.whatsapp ?? null,
        input.consent?.push ?? null,
        input.consent?.voice ?? null,
      );
      // Post-write dedup scan: an UPDATE can introduce a new email or
      // phone that collides with another contact. Best-effort fanout —
      // any failure here must not roll back the upsert.
      this.fanoutDedup(tenantId, row.id);
      return mapContact(row);
    }

    const [row] = await this.prisma.$queryRawUnsafe<ContactRow[]>(
      `INSERT INTO contacts
         (tenant_id, project_id, external_id, email, phone_e164, whatsapp_e164,
          first_name, last_name, locale, timezone, attributes_json,
          consent_email, consent_sms, consent_whatsapp, consent_push, consent_voice)
       VALUES ($1::uuid,$2::uuid,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,$14,$15,$16)
       RETURNING *`,
      tenantId,
      projectId,
      input.externalId ?? null,
      input.email?.toLowerCase() ?? null,
      input.phoneE164 ?? null,
      input.whatsappE164 ?? null,
      input.firstName ?? null,
      input.lastName ?? null,
      input.locale ?? null,
      input.timezone ?? null,
      input.attributes ? JSON.stringify(input.attributes) : null,
      input.consent?.email ?? false,
      input.consent?.sms ?? false,
      input.consent?.whatsapp ?? false,
      input.consent?.push ?? false,
      input.consent?.voice ?? false,
    );
    // Newly-inserted contact: scan for email/phone collisions. Hits land
    // in contact_merge_candidates for the merge-review queue; no auto-
    // merge — operators (or future auto-merge rules) decide.
    this.fanoutDedup(tenantId, row.id);
    return mapContact(row);
  }

  // Fire-and-forget dedup scan against a single contact. Returns void
  // and never throws into the caller.
  private fanoutDedup(tenantId: string, contactId: string): void {
    this.dedup
      .findCandidatesForContact(tenantId, contactId)
      .catch((err: unknown) =>
        this.log.warn(
          `dedup fanout skipped for ${contactId}: ${(err as Error)?.message ?? err}`,
        ),
      );
  }

  async list(
    tenantId: string,
    projectId: string,
    opts: { limit?: number; cursor?: string; search?: string } = {},
  ) {
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
    const rows = await this.prisma.$queryRawUnsafe<ContactRow[]>(
      `SELECT * FROM contacts
       WHERE  tenant_id  = $1::uuid
         AND  project_id = $2::uuid
         AND  deleted_at IS NULL
         AND  ($3::text IS NULL OR (
                lower(email)         LIKE lower('%' || $3 || '%')
                OR phone_e164        LIKE '%' || $3 || '%'
                OR lower(first_name) LIKE lower('%' || $3 || '%')
                OR lower(last_name)  LIKE lower('%' || $3 || '%')
                OR external_id       LIKE '%' || $3 || '%'
              ))
         AND  ($4::uuid IS NULL
               OR updated_at < (SELECT updated_at FROM contacts WHERE id = $4::uuid))
       ORDER  BY updated_at DESC
       LIMIT  $5`,
      tenantId,
      projectId,
      opts.search ?? null,
      opts.cursor ?? null,
      limit + 1,
    );
    const hasMore = rows.length > limit;
    const items = hasMore ? rows.slice(0, limit) : rows;
    return { items: items.map(mapContact), nextCursor: hasMore ? (items[items.length - 1]?.id ?? null) : null };
  }

  async get(tenantId: string, projectId: string, id: string) {
    const [row] = await this.prisma.$queryRawUnsafe<ContactRow[]>(
      `SELECT * FROM contacts
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND project_id = $3::uuid AND deleted_at IS NULL`,
      id,
      tenantId,
      projectId,
    );
    if (!row) throw new BadRequestException('contact not found');
    return mapContact(row);
  }

  async softDelete(tenantId: string, projectId: string, id: string) {
    const [row] = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `UPDATE contacts SET deleted_at = now(), updated_at = now()
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND project_id = $3::uuid AND deleted_at IS NULL
       RETURNING id`,
      id,
      tenantId,
      projectId,
    );
    if (!row) throw new BadRequestException('contact not found');
  }

  @Audit('contact.update', { resourceType: 'Contact' })
  async update(tenantId: string, projectId: string, id: string, input: UpsertContactInput) {
    await this.get(tenantId, projectId, id);
    const [row] = await this.prisma.$queryRawUnsafe<ContactRow[]>(
      `UPDATE contacts
       SET external_id      = COALESCE($2, external_id),
           email            = COALESCE($3, email),
           phone_e164       = COALESCE($4, phone_e164),
           whatsapp_e164    = COALESCE($5, whatsapp_e164),
           first_name       = COALESCE($6, first_name),
           last_name        = COALESCE($7, last_name),
           locale           = COALESCE($8, locale),
           timezone         = COALESCE($9, timezone),
           attributes_json  = CASE WHEN $10::jsonb IS NOT NULL
                                   THEN COALESCE(attributes_json, '{}'::jsonb) || $10::jsonb
                                   ELSE attributes_json END,
           consent_email    = COALESCE($11::boolean, consent_email),
           consent_sms      = COALESCE($12::boolean, consent_sms),
           consent_whatsapp = COALESCE($13::boolean, consent_whatsapp),
           consent_push     = COALESCE($14::boolean, consent_push),
           consent_voice    = COALESCE($15::boolean, consent_voice),
           updated_at       = now()
       WHERE id = $1::uuid AND deleted_at IS NULL
       RETURNING *`,
      id,
      input.externalId ?? null,
      input.email?.toLowerCase() ?? null,
      input.phoneE164 ?? null,
      input.whatsappE164 ?? null,
      input.firstName ?? null,
      input.lastName ?? null,
      input.locale ?? null,
      input.timezone ?? null,
      input.attributes ? JSON.stringify(input.attributes) : null,
      input.consent?.email ?? null,
      input.consent?.sms ?? null,
      input.consent?.whatsapp ?? null,
      input.consent?.push ?? null,
      input.consent?.voice ?? null,
    );
    return mapContact(row);
  }

  @Audit('contact.suppress', { resourceType: 'Contact' })
  async suppress(tenantId: string, projectId: string, channel: string, identifier: string, reason: string) {
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO suppression_entries (tenant_id, project_id, channel, identifier, reason)
       VALUES ($1::uuid, $2::uuid, $3::"ChannelKind", $4, $5)
       ON CONFLICT (project_id, channel, identifier) DO UPDATE SET reason = EXCLUDED.reason`,
      tenantId, projectId, channel, identifier, reason
    );
    return { success: true };
  }

  bulkCount(tenantId: string, projectId: string) {
    return this.prisma.$queryRawUnsafe<{ total: bigint }[]>(
      `SELECT COUNT(*)::bigint AS total
       FROM contacts
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid AND deleted_at IS NULL`,
      tenantId,
      projectId,
    );
  }

  @Audit('contact.merge', { resourceType: 'Contact' })
  async mergeContacts(tenantId: string, projectId: string, keepId: string, mergeId: string) {
    if (keepId === mergeId) throw new BadRequestException('cannot merge a contact with itself');
    await this.get(tenantId, projectId, keepId);
    await this.get(tenantId, projectId, mergeId);
    // Reassign messages and conversations before soft-deleting the merged contact
    await this.prisma.$executeRawUnsafe(
      `UPDATE messages SET contact_id = $1::uuid WHERE contact_id = $2::uuid`,
      keepId,
      mergeId,
    );
    await this.prisma.$executeRawUnsafe(
      `UPDATE conversations SET contact_id = $1::uuid WHERE contact_id = $2::uuid`,
      keepId,
      mergeId,
    );
    await this.prisma.$executeRawUnsafe(
      `UPDATE contacts SET deleted_at = now(), updated_at = now() WHERE id = $1::uuid`,
      mergeId,
    );
    return this.get(tenantId, projectId, keepId);
  }
}
