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

interface TemplateVersionRow {
  id: string;
  variants_json: unknown;
}

@Injectable()
export class TemplateService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly renderer: TemplateRenderer,
  ) {}

  async render(args: RenderArgs): Promise<Rendered> {
    const version = args.templateVersionId
      ? await this.fetchVersion(args.templateVersionId)
      : args.templateId
        ? await this.resolveActiveVersion(args.templateId)
        : null;
    if (!version) throw new NotFoundException('template version not found');

    return this.renderer.render({
      channel: args.channel,
      variants: version.variants_json as Record<string, unknown>,
      variables: args.variables,
      locale: args.locale,
    });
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
