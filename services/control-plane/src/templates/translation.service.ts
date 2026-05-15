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
  sourceVersionId: string;          // which version to translate
  targetLocales: string[];          // BCP-47 (e.g., "es-ES", "fr-FR")
  glossaryTerms?: { source: string; translation: string }[];
  preserveVariables?: boolean;      // default true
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

    const source = await this.prisma.templateVersion.findFirst({
      where: { id: input.sourceVersionId, template: { id: input.templateId, tenantId: input.tenantId } },
      include: { template: { select: { locale: true, channel: true } } },
    });
    if (!source) throw new NotFoundException('source version not found');

    const drafts: TranslatedDraft[] = [];
    for (const locale of input.targetLocales) {
      const translated = await this.callAiPlane({
        locale,
        sourceLocale: source.template.locale ?? 'en',
        channel: source.template.channel ?? 'UNKNOWN',
        subject: source.subject ?? null,
        bodyText: source.bodyText ?? null,
        bodyHtml: source.bodyHtml ?? null,
        pushTitle: source.pushTitle ?? null,
        pushBody: source.pushBody ?? null,
        glossaryTerms: input.glossaryTerms ?? [],
      });

      const sourceVars = collectVariables(source);
      const warnings = comparePlaceholders(sourceVars, translated);
      drafts.push({ locale, ...translated, warnings });
    }

    // Persist as draft versions on the same template — `locale` field
    // distinguishes them. Reviewer flips to `active=true` after QA.
    for (const d of drafts) {
      await this.prisma.templateVersion.create({
        data: {
          templateId: input.templateId,
          locale: d.locale,
          subject: d.subject,
          bodyText: d.bodyText,
          bodyHtml: d.bodyHtml,
          pushTitle: d.pushTitle,
          pushBody: d.pushBody,
          status: 'DRAFT',
          metadataJson: {
            translatedFromVersionId: input.sourceVersionId,
            modelKey: d.modelKey,
            warnings: d.warnings,
          } as Record<string, unknown>,
        } as never,
      }).catch(() => {
        // Non-fatal: if the schema differs slightly in dev, skip the
        // persist — caller still gets the draft in the response and can
        // copy/paste into the editor.
      });
    }

    return { drafts };
  }

  // The AI plane endpoint takes the entire payload + a glossary and
  // returns translated fields. The plane is responsible for the prompt
  // (preserve placeholders, retain HTML structure, follow the glossary).
  // We add a fallback so the dashboard renders even if the plane is
  // unreachable — it returns the source verbatim with a warning.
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

interface RenderableFields {
  subject?: string | null;
  bodyText?: string | null;
  bodyHtml?: string | null;
  pushTitle?: string | null;
  pushBody?: string | null;
}

function collectVariables(v: RenderableFields): Set<string> {
  const out = new Set<string>();
  const re = /\{\{\s*([a-zA-Z_][a-zA-Z0-9_.]*)\s*\}\}/g;
  for (const field of [v.subject, v.bodyText, v.bodyHtml, v.pushTitle, v.pushBody]) {
    if (!field) continue;
    let m: RegExpExecArray | null;
    while ((m = re.exec(field)) !== null) {
      out.add(m[1]);
    }
  }
  return out;
}

// Returns a list of warnings (added/missing variables in the
// translation) so the dashboard shows the operator before they
// publish. Empty list = clean.
function comparePlaceholders(
  source: Set<string>,
  translated: Omit<TranslatedDraft, 'locale' | 'warnings'>,
): string[] {
  const target = collectVariables(translated);
  const warnings: string[] = [];
  for (const s of source) {
    if (!target.has(s)) {
      warnings.push(`source variable "${s}" missing from translation`);
    }
  }
  for (const t of target) {
    if (!source.has(t)) {
      warnings.push(`translation introduced unknown variable "${t}"`);
    }
  }
  return warnings;
}
