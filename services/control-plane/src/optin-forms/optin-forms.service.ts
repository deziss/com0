import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';
import * as crypto from 'node:crypto';

export type FormStatus = 'ACTIVE' | 'DRAFT' | 'ARCHIVED';
export type SubmissionStatus = 'PENDING_CONFIRMATION' | 'CONFIRMED' | 'EXPIRED' | 'REJECTED';

interface CreateFormInput {
  tenantId: string;
  projectId: string;
  slug?: string;
  name: string;
  channels?: string[];
  fieldsJson?: unknown[];
  brandingJson?: Record<string, unknown>;
  legalText?: string;
  doubleOptin?: boolean;
  confirmationTemplateId?: string;
  successRedirectUrl?: string;
  customDomain?: string;
}

interface SubmitFormInput {
  tenantId: string;
  formId: string;
  fieldValues: Record<string, unknown>;
  ipAddressEnc?: string;
  referrerUrl?: string;
  userAgentHash?: string;
  contactId?: string;
  consentedChannels?: string[];
}

interface Row { [key: string]: unknown }

@Injectable()
export class OptinFormsService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Form CRUD ----------------------------------------------------

  listForms(tenantId: string, projectId: string, status?: FormStatus) {
    if (status) {
      return this.prisma.$queryRawUnsafe<Row[]>(
        `SELECT * FROM optin_forms
         WHERE tenant_id = $1::uuid AND project_id = $2::uuid AND status = $3
         ORDER BY created_at DESC`,
        tenantId, projectId, status,
      );
    }
    return this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM optin_forms WHERE tenant_id = $1::uuid AND project_id = $2::uuid
       ORDER BY created_at DESC`,
      tenantId, projectId,
    );
  }

  async getForm(id: string, tenantId: string) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM optin_forms WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      id, tenantId,
    );
    if (!rows.length) throw new NotFoundException('Form not found');
    return rows[0];
  }

  async getFormBySlug(tenantId: string, slug: string) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM optin_forms
        WHERE tenant_id = $1::uuid AND slug = $2 AND status = 'ACTIVE'`,
      tenantId, slug,
    );
    if (!rows.length) throw new NotFoundException('Form not found');
    return rows[0];
  }

  async createForm(input: CreateFormInput) {
    const slug = input.slug ?? crypto.randomBytes(5).toString('hex');
    const existing = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id FROM optin_forms WHERE tenant_id = $1::uuid AND slug = $2`,
      input.tenantId, slug,
    );
    if (existing.length) throw new ConflictException(`Slug '${slug}' already in use`);

    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `INSERT INTO optin_forms
         (tenant_id, project_id, slug, name, channels, fields_json,
          branding_json, legal_text, double_optin, confirmation_template_id,
          success_redirect_url, custom_domain)
       VALUES ($1::uuid,$2::uuid,$3,$4,$5,$6,$7,$8,$9,$10::uuid,$11,$12)
       RETURNING *`,
      input.tenantId,
      input.projectId,
      slug,
      input.name,
      input.channels ?? [],
      JSON.stringify(input.fieldsJson ?? []),
      JSON.stringify(input.brandingJson ?? {}),
      input.legalText ?? null,
      input.doubleOptin ?? false,
      input.confirmationTemplateId ?? null,
      input.successRedirectUrl ?? null,
      input.customDomain ?? null,
    );
    return rows[0];
  }

  async setStatus(id: string, tenantId: string, status: FormStatus) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `UPDATE optin_forms SET status = $1, updated_at = now()
       WHERE id = $2::uuid AND tenant_id = $3::uuid RETURNING *`,
      status, id, tenantId,
    );
    if (!rows.length) throw new NotFoundException('Form not found');
    return rows[0];
  }

  // ---------- Submissions --------------------------------------------------

  async submit(input: SubmitFormInput) {
    const form = await this.getForm(input.formId, input.tenantId);
    if (form['status'] !== 'ACTIVE') {
      throw new BadRequestException('Form is not active');
    }

    const doubleOptin = form['double_optin'] as boolean;
    let confirmationToken: string | null = null;
    let tokenExpiresAt: string | null = null;
    let status: SubmissionStatus = 'CONFIRMED';

    if (doubleOptin) {
      confirmationToken = crypto.randomBytes(32).toString('hex');
      tokenExpiresAt = new Date(Date.now() + 72 * 60 * 60 * 1000).toISOString();
      status = 'PENDING_CONFIRMATION';
    }

    const fieldValuesEnc = JSON.stringify(input.fieldValues); // real impl: encrypt with tenant DEK

    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `INSERT INTO optin_form_submissions
         (form_id, tenant_id, contact_id, field_values_enc, consented_channels,
          status, confirmation_token, token_expires_at,
          ip_address_enc, referrer_url, user_agent_hash)
       VALUES ($1::uuid,$2::uuid,$3::uuid,$4,$5,$6,$7,$8,$9,$10,$11)
       RETURNING *`,
      input.formId,
      input.tenantId,
      input.contactId ?? null,
      fieldValuesEnc,
      input.consentedChannels ?? (form['channels'] as string[]),
      status,
      confirmationToken,
      tokenExpiresAt,
      input.ipAddressEnc ?? null,
      input.referrerUrl ?? null,
      input.userAgentHash ?? null,
    );

    await this.prisma.$executeRawUnsafe(
      `UPDATE optin_forms SET submission_count = submission_count + 1, updated_at = now()
        WHERE id = $1::uuid`,
      input.formId,
    );

    return {
      submission: rows[0],
      requiresConfirmation: doubleOptin,
      successRedirectUrl: form['success_redirect_url'],
    };
  }

  async confirm(token: string) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM optin_form_submissions
       WHERE confirmation_token = $1 AND status = 'PENDING_CONFIRMATION'`,
      token,
    );
    if (!rows.length) throw new NotFoundException('Invalid or expired confirmation token');

    const sub = rows[0];
    if (sub['token_expires_at'] && new Date(sub['token_expires_at'] as string) < new Date()) {
      await this.prisma.$executeRawUnsafe(
        `UPDATE optin_form_submissions SET status = 'EXPIRED' WHERE id = $1::uuid`, sub['id'],
      );
      throw new BadRequestException('Confirmation token has expired');
    }

    const confirmed = await this.prisma.$queryRawUnsafe<Row[]>(
      `UPDATE optin_form_submissions
       SET status = 'CONFIRMED', confirmed_at = now(),
           confirmation_token = NULL
       WHERE id = $1::uuid RETURNING *`,
      sub['id'],
    );

    await this.prisma.$executeRawUnsafe(
      `UPDATE optin_forms SET confirmation_count = confirmation_count + 1, updated_at = now()
       WHERE id = $1::uuid`,
      sub['form_id'],
    );

    return {
      submission: confirmed[0],
      formId: sub['form_id'],
      tenantId: sub['tenant_id'],
      consentedChannels: sub['consented_channels'],
      contactId: sub['contact_id'],
    };
  }

  listSubmissions(formId: string, tenantId: string, status?: SubmissionStatus, limit = 50) {
    if (status) {
      return this.prisma.$queryRawUnsafe<Row[]>(
        `SELECT s.* FROM optin_form_submissions s
         JOIN optin_forms f ON f.id = s.form_id
         WHERE s.form_id = $1::uuid AND f.tenant_id = $2::uuid AND s.status = $3
         ORDER BY s.submitted_at DESC LIMIT $4`,
        formId, tenantId, status, limit,
      );
    }
    return this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT s.* FROM optin_form_submissions s
       JOIN optin_forms f ON f.id = s.form_id
       WHERE s.form_id = $1::uuid AND f.tenant_id = $2::uuid
       ORDER BY s.submitted_at DESC LIMIT $3`,
      formId, tenantId, limit,
    );
  }

  // ---------- Expiry sweep (cron-callable) ---------------------------------

  sweepExpiredTokens() {
    return this.prisma.$executeRawUnsafe(
      `UPDATE optin_form_submissions
       SET status = 'EXPIRED'
       WHERE status = 'PENDING_CONFIRMATION'
         AND token_expires_at < now()`,
    );
  }
}
