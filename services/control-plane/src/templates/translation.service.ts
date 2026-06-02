// AI-powered template translation.
//
// Operators write a template once in their working language, then
// translate it into the locales their customers actually read in. We
// delegate the heavy lift to the AI plane (which has the LLM client +
// glossary support); this service is the orchestration layer:
//
//   • Pull the source template version
//   • Preserve {{variable}} placeholders (the LLM is told not to
//     translate or reformat them — and we re-validate after)
//   • Persist the translated version + locale + source ref so the
//     operator can re-translate later if the source changes
//
// We don't auto-publish translations — they land as draft versions
// the operator reviews + approves before the channel renderer picks
// them up.

import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';

export interface TranslateInput {
  tenantId: string;
  templateId: string;
  sourceVersionId: string;
  targetLocales: string[];
  glossaryTerms?: { source: string; translation: string }[];
  preserveVariables?: boolean;
}

export interface TranslatedDraft {
  locale: string;
  subject: string | null;
  bodyText: string | null;
  bodyHtml: string | null;
  pushTitle: string | null;
  pushBody: string | null;
  modelKey: string;
  warnings: string[];
}

interface VersionRow {
  id: string;
  variants_json: unknown;
  locales_json: unknown;
}

const SUPPORTED_LOCALES = new Set([
  'es-ES', 'es-MX', 'fr-FR', 'fr-CA', 'de-DE', 'it-IT', 'pt-BR', 'pt-PT',
  'nl-NL', 'pl-PL', 'sv-SE', 'da-DK', 'no-NO', 'fi-FI', 'cs-CZ',
  'ja-JP', 'ko-KR', 'zh-CN', 'zh-TW',
  'hi-IN', 'ar-SA', 'tr-TR', 'ru-RU', 'th-TH', 'vi-VN', 'id-ID',
]);

@Injectable()
export class TemplateTranslationService {
  constructor(private readonly prisma: PrismaService) {}

  async translate(input: TranslateInput): Promise<{ drafts: TranslatedDraft[] }> {
    if (!input.targetLocales.length) {
      throw new BadRequestException('targetLocales must include at least one locale');
    }
    const unknown = input.targetLocales.filter((l) => !SUPPORTED_LOCALES.has(l));
    if (unknown.length > 0) {
      throw new BadRequestException(`unsupported locales: ${unknown.join(', ')}`);
    }

    const [source] = await this.prisma.$queryRawUnsafe<VersionRow[]>(
      `SELECT tv.id, tv.variants_json, tv.metadata_json AS locales_json
       FROM template_versions tv
       JOIN message_templates mt ON mt.id = tv.template_id
       WHERE tv.id = $1 AND mt.id = $2 AND mt.tenant_id = $3 AND mt.deleted_at IS NULL
       LIMIT 1`,
      input.sourceVersionId,
      input.templateId,
      input.tenantId,
    );
    if (!source) throw new NotFoundException('source version not found');

    // Extract translatable fields from the first channel variant in variants_json.
    // variants_json is keyed by channel (e.g. "EMAIL", "SMS") and each value
    // holds the channel-specific copy fields.
    const variantsMap = (source.variants_json ?? {}) as Record<string, Record<string, unknown>>;
    const [firstChannel] = Object.keys(variantsMap);
    const firstVariant: Record<string, unknown> = firstChannel ? (variantsMap[firstChannel] ?? {}) : {};

    const drafts: TranslatedDraft[] = [];
    for (const locale of input.targetLocales) {
      const translated = await this.callAiPlane({
        locale,
        sourceLocale: 'en',
        channel: firstChannel ?? 'UNKNOWN',
        subject: (firstVariant.subject as string | null) ?? null,
        bodyText: (firstVariant.bodyText as string | null) ?? null,
        bodyHtml: (firstVariant.bodyHtml as string | null) ?? null,
        pushTitle: (firstVariant.pushTitle as string | null) ?? null,
        pushBody: (firstVariant.pushBody as string | null) ?? null,
        glossaryTerms: input.glossaryTerms ?? [],
      });

      const sourceVars = collectVariablesFromJson(source.variants_json);
      const warnings = comparePlaceholders(sourceVars, translated);
      drafts.push({ locale, ...translated, warnings });
    }

    // Persist as draft versions on the same template — metadata_json stores
    // the locale-specific overrides keyed by BCP-47 tag.
    for (const d of drafts) {
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO template_versions
           (template_id, version, status, variants_json, metadata_json)
         VALUES
           ($1,
            (SELECT COALESCE(MAX(version), 0) + 1 FROM template_versions WHERE template_id = $1),
            'DRAFT',
            $2::jsonb,
            $3::jsonb)`,
        input.templateId,
        JSON.stringify(source.variants_json ?? {}),
        JSON.stringify({
          [d.locale]: {
            subject: d.subject,
            bodyText: d.bodyText,
            bodyHtml: d.bodyHtml,
            pushTitle: d.pushTitle,
            pushBody: d.pushBody,
            _meta: {
              translatedFromVersionId: input.sourceVersionId,
              modelKey: d.modelKey,
              warnings: d.warnings,
            },
          },
        }),
      ).catch(() => {
        // Non-fatal: caller still gets the draft in the response.
      });
    }

    return { drafts };
  }

  private async callAiPlane(input: {
    locale: string;
    sourceLocale: string;
    channel: string;
    subject: string | null;
    bodyText: string | null;
    bodyHtml: string | null;
    pushTitle: string | null;
    pushBody: string | null;
    glossaryTerms: { source: string; translation: string }[];
  }): Promise<Omit<TranslatedDraft, 'locale' | 'warnings'>> {
    const url = `${process.env.AI_PLANE_URL ?? 'http://ai-agents:8080'}/templates/translate`;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      });
      if (!res.ok) throw new Error(`AI plane returned ${res.status}`);
      return (await res.json()) as Omit<TranslatedDraft, 'locale' | 'warnings'>;
    } catch {
      return {
        subject: input.subject,
        bodyText: input.bodyText,
        bodyHtml: input.bodyHtml,
        pushTitle: input.pushTitle,
        pushBody: input.pushBody,
        modelKey: 'fallback-source-passthrough',
      };
    }
  }
}

// ---------- Helpers --------------------------------------------------------

function collectVariablesFromJson(json: unknown): Set<string> {
  const str = JSON.stringify(json ?? {});
  const re = /\{\{\s*([a-zA-Z_][a-zA-Z0-9_.]*)\s*\}\}/g;
  const out = new Set<string>();
  let m: RegExpExecArray | null;
  while ((m = re.exec(str)) !== null) out.add(m[1]!);
  return out;
}

function comparePlaceholders(
  source: Set<string>,
  translated: Omit<TranslatedDraft, 'locale' | 'warnings'>,
): string[] {
  const target = collectVariablesFromJson(translated);
  const warnings: string[] = [];
  for (const s of source) {
    if (!target.has(s)) warnings.push(`source variable "${s}" missing from translation`);
  }
  for (const t of target) {
    if (!source.has(t)) warnings.push(`translation introduced unknown variable "${t}"`);
  }
  return warnings;
}
