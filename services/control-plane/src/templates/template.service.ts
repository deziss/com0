import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';
import { TemplateRenderer, type Rendered } from './template.renderer.js';

interface RenderArgs {
  templateVersionId?: string;
  templateId?: string;
  channel: string;
  variables: Record<string, unknown>;
  locale?: string;
}

@Injectable()
export class TemplateService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly renderer: TemplateRenderer,
  ) {}

  /**
   * Resolve a template (by explicit version id, or by template's `activeVersionId`)
   * and render it for the given channel + variables.
   *
   * Used by the control-plane send pipeline before publishing the dispatch
   * outbox row, so dispatchers receive a fully-rendered payload.
   */
  async render(args: RenderArgs): Promise<Rendered> {
    const version = args.templateVersionId
      ? await this.prisma.templateVersion.findUnique({ where: { id: args.templateVersionId } })
      : args.templateId
        ? await this.resolveActiveVersion(args.templateId)
        : null;
    if (!version) throw new NotFoundException('template version not found');

    return this.renderer.render({
      channel: args.channel,
      variants: version.variantsJson as Record<string, unknown>,
      variables: args.variables,
      locale: args.locale,
    });
  }

  private async resolveActiveVersion(templateId: string) {
    const tpl = await this.prisma.messageTemplate.findUnique({ where: { id: templateId } });
    if (!tpl?.activeVersionId) return null;
    return this.prisma.templateVersion.findUnique({ where: { id: tpl.activeVersionId } });
  }
}
