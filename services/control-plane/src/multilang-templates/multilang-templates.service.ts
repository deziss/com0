// Multi-language template variants.
//
// One template, many bodies. The dispatcher calls `resolveForLocale()`
// at send time and gets back the right variant given the recipient's
// locale + the tenant's fallback config. Resolution order:
//
//   1. Exact match ('fr-CA').
//   2. Language only ('fr').
//   3. Tenant fallback locale.
//   4. English ('en').
//   5. Throw — no variant available, dispatcher decides whether to
//      drop the send or fall back to the canonical template body.
//
// Translations can be human-authored, MT (Google/DeepL/OpenAI), or
// imported from a localization tool. We flag reviewed/unreviewed so
// the dashboard can surface "12 unreviewed translations".

import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type TranslationSource = 'HUMAN' | 'MACHINE' | 'IMPORTED';
export type MtProvider = 'GOOGLE' | 'DEEPL' | 'OPENAI' | 'none';

export interface TemplateTranslation {
  id: string;
  tenantId: string;
  templateId: string;
  locale: string;
  subject: string | null;
  body: string;
  source: TranslationSource;
  reviewed: boolean;
  reviewedBy: string | null;
  reviewedAt: string | null;
  fingerprint: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface LocaleSettings {
  tenantId: string;
  fallbackLocale: string;
  supportedLocales: string[];
  machineTranslateProvider: MtProvider | null;
}

export interface ResolvedVariant {
  locale: string;
  subject: string | null;
  body: string;
  source: TranslationSource;
  reviewed: boolean;
  matchedBy: 'EXACT' | 'LANGUAGE' | 'FALLBACK' | 'EN';
}

@Injectable()
export class MultilangTemplatesService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Translation CRUD --------------------------------------------

  async upsertTranslation(input: {
    tenantId: string;
    templateId: string;
    locale: string;
    subject?: string;
    body: string;
    source?: TranslationSource;
    reviewed?: boolean;
    reviewedBy?: string;
  }): Promise<TemplateTranslation> {
    const locale = normalizeLocale(input.locale);
    const fingerprint = crypto
      .createHash('sha256')
      .update(`${input.subject ?? ''}\n${input.body}`)
      .digest('hex');
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO template_translations
         (tenant_id, template_id, locale, subject, body, source,
          reviewed, reviewed_by, reviewed_at, fingerprint)
       VALUES ($1::uuid, $2::uuid, $3, $4, $5,
               COALESCE($6, 'HUMAN'),
               COALESCE($7, FALSE),
               $8::uuid,
               CASE WHEN COALESCE($7, FALSE) THEN now() ELSE NULL END,
               $9)
       ON CONFLICT (template_id, locale) DO UPDATE SET
         subject = EXCLUDED.subject,
         body = EXCLUDED.body,
         source = EXCLUDED.source,
         reviewed = EXCLUDED.reviewed,
         reviewed_by = COALESCE(EXCLUDED.reviewed_by, template_translations.reviewed_by),
         reviewed_at = CASE WHEN EXCLUDED.reviewed THEN now()
                            ELSE template_translations.reviewed_at END,
         fingerprint = EXCLUDED.fingerprint,
         updated_at = now()`,
      input.tenantId,
      input.templateId,
      locale,
      input.subject ?? null,
      input.body,
      input.source,
      input.reviewed,
      input.reviewedBy ?? null,
      fingerprint,
    );
    const [row] = await this.prisma.$queryRawUnsafe<RawTranslation[]>(
      `SELECT * FROM template_translations
       WHERE template_id = $1::uuid AND locale = $2`,
      input.templateId,
      locale,
    );
    return toTranslation(row);
  }

  async listTranslations(input: {
    tenantId: string;
    templateId: string;
  }): Promise<TemplateTranslation[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawTranslation[]>(
      `SELECT * FROM template_translations
       WHERE tenant_id = $1::uuid AND template_id = $2::uuid
       ORDER BY locale`,
      input.tenantId,
      input.templateId,
    );
    return rows.map(toTranslation);
  }

  async markReviewed(input: {
    tenantId: string;
    templateId: string;
    locale: string;
    reviewedBy: string;
  }): Promise<void> {
    const result = await this.prisma.$executeRawUnsafe(
      `UPDATE template_translations
       SET reviewed = TRUE,
           reviewed_by = $4::uuid,
           reviewed_at = now(),
           updated_at = now()
       WHERE tenant_id = $1::uuid
         AND template_id = $2::uuid
         AND locale = $3`,
      input.tenantId,
      input.templateId,
      normalizeLocale(input.locale),
      input.reviewedBy,
    );
    if (result === 0) throw new NotFoundException('translation not found');
  }

  async unreviewedCount(tenantId: string): Promise<number> {
    type Row = { count: bigint };
    const [row] = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT COUNT(*)::bigint AS count
       FROM template_translations
       WHERE tenant_id = $1::uuid AND reviewed = FALSE`,
      tenantId,
    );
    return Number(row?.count ?? 0);
  }

  // ---------- Resolution (dispatcher hot path) ---------------------------

  async resolveForLocale(input: {
    tenantId: string;
    templateId: string;
    recipientLocale?: string;
  }): Promise<ResolvedVariant> {
    const settings = await this.getSettings(input.tenantId);

    const candidates: { tag: ResolvedVariant['matchedBy']; locale: string }[] = [];
    if (input.recipientLocale) {
      const normalized = normalizeLocale(input.recipientLocale);
      candidates.push({ tag: 'EXACT', locale: normalized });
      const lang = normalized.split('-')[0];
      if (lang !== normalized) candidates.push({ tag: 'LANGUAGE', locale: lang });
    }
    if (settings.fallbackLocale && !candidates.find((c) => c.locale === settings.fallbackLocale)) {
      candidates.push({ tag: 'FALLBACK', locale: settings.fallbackLocale });
    }
    if (!candidates.find((c) => c.locale === 'en')) {
      candidates.push({ tag: 'EN', locale: 'en' });
    }

    for (const c of candidates) {
      const [row] = await this.prisma.$queryRawUnsafe<RawTranslation[]>(
        `SELECT * FROM template_translations
         WHERE tenant_id = $1::uuid
           AND template_id = $2::uuid
           AND locale = $3`,
        input.tenantId,
        input.templateId,
        c.locale,
      );
      if (row) {
        return {
          locale: row.locale,
          subject: row.subject,
          body: row.body,
          source: row.source,
          reviewed: row.reviewed,
          matchedBy: c.tag,
        };
      }
    }
    throw new NotFoundException('no template variant available for the requested locales');
  }

  // ---------- Settings ---------------------------------------------------

  async getSettings(tenantId: string): Promise<LocaleSettings> {
    type Row = {
      tenant_id: string;
      fallback_locale: string;
      supported_locales: string[];
      machine_translate_provider: MtProvider | null;
    };
    const [row] = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM tenant_locale_settings WHERE tenant_id = $1::uuid`,
      tenantId,
    );
    if (!row) {
      return {
        tenantId,
        fallbackLocale: 'en',
        supportedLocales: ['en'],
        machineTranslateProvider: null,
      };
    }
    return {
      tenantId: row.tenant_id,
      fallbackLocale: row.fallback_locale,
      supportedLocales: row.supported_locales,
      machineTranslateProvider: row.machine_translate_provider,
    };
  }

  async updateSettings(input: {
    tenantId: string;
    fallbackLocale?: string;
    supportedLocales?: string[];
    machineTranslateProvider?: MtProvider | null;
  }): Promise<LocaleSettings> {
    if (input.fallbackLocale && !/^[a-z]{2,3}(-[A-Z]{2})?$/.test(input.fallbackLocale)) {
      throw new BadRequestException(`invalid locale "${input.fallbackLocale}"`);
    }
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO tenant_locale_settings
         (tenant_id, fallback_locale, supported_locales, machine_translate_provider)
       VALUES ($1::uuid, COALESCE($2, 'en'),
               COALESCE($3::text[], ARRAY['en']),
               $4)
       ON CONFLICT (tenant_id) DO UPDATE SET
         fallback_locale = COALESCE(EXCLUDED.fallback_locale, tenant_locale_settings.fallback_locale),
         supported_locales = COALESCE(EXCLUDED.supported_locales, tenant_locale_settings.supported_locales),
         machine_translate_provider = COALESCE(EXCLUDED.machine_translate_provider, tenant_locale_settings.machine_translate_provider),
         updated_at = now()`,
      input.tenantId,
      input.fallbackLocale,
      input.supportedLocales,
      input.machineTranslateProvider,
    );
    return this.getSettings(input.tenantId);
  }
}

// ---------- Helpers --------------------------------------------------------

function normalizeLocale(locale: string): string {
  const [lang, region] = locale.trim().split('-');
  return region ? `${lang.toLowerCase()}-${region.toUpperCase()}` : lang.toLowerCase();
}

interface RawTranslation {
  id: string;
  tenant_id: string;
  template_id: string;
  locale: string;
  subject: string | null;
  body: string;
  source: TranslationSource;
  reviewed: boolean;
  reviewed_by: string | null;
  reviewed_at: Date | null;
  fingerprint: string | null;
  created_at: Date;
  updated_at: Date;
}

function toTranslation(r: RawTranslation): TemplateTranslation {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    templateId: r.template_id,
    locale: r.locale,
    subject: r.subject,
    body: r.body,
    source: r.source,
    reviewed: r.reviewed,
    reviewedBy: r.reviewed_by,
    reviewedAt: r.reviewed_at?.toISOString() ?? null,
    fingerprint: r.fingerprint,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}
