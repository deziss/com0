import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';
import { TemplateRenderer, type Rendered } from './template.renderer.js';
import { MultilangTemplatesService } from '../multilang-templates/multilang-templates.service.js';

interface RenderArgs {
  // Multilang resolution requires (tenantId, templateId, locale) so that
  // the right per-locale variant is selected. When tenantId or templateId
  // is missing — e.g. render-by-version diagnostics — multilang is
  // skipped silently and the canonical body is returned.
  tenantId?: string;
  templateVersionId?: string;
  templateId?: string;
  channel: string;
  variables: Record<string, unknown>;
  locale?: string;
}

interface TemplateVersionRow {
  id: string;
  variants_json: unknown;
}

@Injectable()
export class TemplateService {
  private readonly log = new Logger(TemplateService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly renderer: TemplateRenderer,
    private readonly multilang: MultilangTemplatesService,
  ) {}

  async render(args: RenderArgs): Promise<Rendered> {
    const version = args.templateVersionId
      ? await this.fetchVersion(args.templateVersionId)
      : args.templateId
        ? await this.resolveActiveVersion(args.templateId)
        : null;
    if (!version) throw new NotFoundException('template version not found');

    const rendered = await this.renderer.render({
      channel: args.channel,
      variants: version.variants_json as Record<string, unknown>,
      variables: args.variables,
      locale: args.locale,
    });

    // Overlay the multilang translation when available. Resolution is
    // exact-locale → language-only → tenant-fallback → English; the
    // service throws NotFoundException only when no variant at all
    // exists (template-version path), which we swallow because the
    // canonical body in `rendered` is the safe default.
    if (args.tenantId && args.templateId) {
      try {
        const variant = await this.multilang.resolveForLocale({
          tenantId: args.tenantId,
          templateId: args.templateId,
          recipientLocale: args.locale,
        });
        // Only swap when we matched something other than the default
        // English row — matchedBy:'EN' is what the canonical renderer
        // would have produced anyway.
        if (variant.matchedBy !== 'EN') {
          return overlayTranslation(rendered, variant);
        }
      } catch (err) {
        // NotFoundException = no variants registered for this template;
        // pass through silently. Any other failure is logged but
        // doesn't break the send.
        if ((err as Error).name !== 'NotFoundException') {
          this.log.warn(`multilang resolution skipped: ${(err as Error).message}`);
        }
      }
    }

    return rendered;
  }

  private async fetchVersion(id: string): Promise<TemplateVersionRow | null> {
    const [row] = await this.prisma.$queryRawUnsafe<TemplateVersionRow[]>(
      `SELECT id, variants_json FROM template_versions WHERE id = $1`,
      id,
    );
    return row ?? null;
  }

  private async resolveActiveVersion(templateId: string): Promise<TemplateVersionRow | null> {
    const [row] = await this.prisma.$queryRawUnsafe<TemplateVersionRow[]>(
      `SELECT tv.id, tv.variants_json
       FROM message_templates mt
       JOIN template_versions tv ON tv.id = mt.active_version_id
       WHERE mt.id = $1 AND mt.deleted_at IS NULL`,
      templateId,
    );
    return row ?? null;
  }
}

// Merge the translated subject + body onto the canonical Rendered shape.
// Preserves channel-specific fields (e.g. push image, MMS media) the
// canonical body already produced — multilang only stores the text body.
function overlayTranslation(
  base: Rendered,
  variant: { locale: string; subject: string | null; body: string },
): Rendered {
  const merged: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  if (variant.subject) merged.subject = variant.subject;
  if (variant.body) {
    merged.text = variant.body;
    merged.body = variant.body;
    // Re-render of HTML is out of scope at this layer — the bundled
    // editor wraps the body string in the brand layout; downstream
    // dispatcher reads `text` for plaintext and `html` for rich.
    if (merged.html && typeof merged.html === 'string') {
      // Best-effort substitute the visible text inside the HTML wrapper.
      // The wrapper typically uses {{body}} as a placeholder — leave it
      // alone if not present.
      merged.html = (merged.html as string).replace(
        /\{\{\s*body\s*\}\}/gi,
        variant.body,
      );
    }
  }
  merged._localeResolved = variant.locale;
  return merged as Rendered;
}
