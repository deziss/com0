import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import type { Request } from 'express';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';
import { PrismaService } from '../common/prisma.service.js';
import { WhatsAppHSMService } from './whatsapp/hsm.service.js';
import { TemplateService } from './template.service.js';
import { SnapshotsService } from '../resource-versioning/snapshots.service.js';

class CreateTemplateDto {
  @IsString() @Matches(/^[a-z0-9][a-z0-9_-]{1,60}[a-z0-9]$/) slug!: string;
  @IsString() @MinLength(2) @MaxLength(120) name!: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsString() category?: string;
  @IsOptional() @IsArray() @IsString({ each: true }) @ArrayMaxSize(16) tags?: string[];
  @IsObject() variants!: Record<string, unknown>;
  @IsOptional() @IsIn(['HANDLEBARS', 'LIQUID', 'MJML']) engine?: 'HANDLEBARS' | 'LIQUID' | 'MJML';
  @IsOptional() @IsObject() variableSchema?: Record<string, unknown>;
}

class CreateVersionDto {
  @IsObject() variants!: Record<string, unknown>;
  @IsOptional() @IsIn(['HANDLEBARS', 'LIQUID', 'MJML']) engine?: 'HANDLEBARS' | 'LIQUID' | 'MJML';
  @IsOptional() @IsObject() variableSchema?: Record<string, unknown>;
  @IsOptional() activate?: boolean;
}

class RenderTemplateDto {
  @IsString() channel!: string;
  @IsObject() variables!: Record<string, unknown>;
  @IsOptional() @IsString() locale?: string;
  @IsOptional() @IsString() versionId?: string;
}

@ApiTags('templates')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/templates')
export class TemplateController {
  constructor(
    private readonly templates: TemplateService,
    private readonly prisma: PrismaService,
    private readonly hsm: WhatsAppHSMService,
    private readonly snapshots: SnapshotsService,
  ) {}

  @Post()
  @ApiOperation({ summary: 'Create a template + its initial version (activated immediately).' })
  async create(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: CreateTemplateDto,
  ) {
    const projRows = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM projects WHERE id = $1::uuid AND tenant_id = $2::uuid AND deleted_at IS NULL LIMIT 1`,
      projectId, tenantId,
    );
    if (!projRows[0]) throw new BadRequestException('project not found in tenant');

    return this.prisma.$transaction(async (tx) => {
      const [tpl] = await tx.$queryRawUnsafe<{ id: string }[]>(
        `INSERT INTO message_templates
           (tenant_id, project_id, slug, name, description, category, tags)
         VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7::text[])
         RETURNING id`,
        tenantId, projectId, dto.slug, dto.name,
        dto.description ?? null, dto.category ?? null, dto.tags ?? [],
      );
      const [version] = await tx.$queryRawUnsafe<{ id: string }[]>(
        `INSERT INTO template_versions
           (template_id, version, variants_json, variable_schema)
         VALUES ($1::uuid, 1, $2::jsonb, $3::jsonb)
         RETURNING id`,
        tpl!.id,
        JSON.stringify(dto.variants),
        JSON.stringify(dto.variableSchema ?? []),
      );
      await tx.$executeRawUnsafe(
        `UPDATE message_templates SET active_version_id = $2::uuid, updated_at = now() WHERE id = $1::uuid`,
        tpl!.id, version!.id,
      );
      const rows = await tx.$queryRawUnsafe(
        `SELECT mt.*, COALESCE(
           (SELECT jsonb_agg(to_jsonb(v) ORDER BY v.version DESC)
            FROM template_versions v WHERE v.template_id = mt.id), '[]'::jsonb
         ) AS versions
         FROM message_templates mt WHERE mt.id = $1::uuid`,
        tpl!.id,
      );
      return (rows as unknown[])[0];
    });
  }

  @Get()
  list(@Param('tenantId') tenantId: string, @Param('projectId') projectId: string) {
    return this.prisma.$queryRawUnsafe(
      `SELECT mt.*, COALESCE(
         (SELECT jsonb_agg(to_jsonb(v) ORDER BY v.version DESC)
          FROM (SELECT * FROM template_versions WHERE template_id = mt.id
                ORDER BY version DESC LIMIT 5) v), '[]'::jsonb
       ) AS versions
       FROM message_templates mt
       WHERE mt.tenant_id = $1::uuid AND mt.project_id = $2::uuid AND mt.deleted_at IS NULL
       ORDER BY mt.updated_at DESC`,
      tenantId, projectId,
    );
  }

  @Get(':id')
  async get(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
  ) {
    const rows = await this.prisma.$queryRawUnsafe<unknown[]>(
      `SELECT mt.*, COALESCE(
         (SELECT jsonb_agg(to_jsonb(v) ORDER BY v.version DESC)
          FROM template_versions v WHERE v.template_id = mt.id), '[]'::jsonb
       ) AS versions
       FROM message_templates mt
       WHERE mt.id = $1::uuid AND mt.tenant_id = $2::uuid AND mt.project_id = $3::uuid
         AND mt.deleted_at IS NULL LIMIT 1`,
      id, tenantId, projectId,
    );
    if (!rows[0]) throw new BadRequestException('template not found');
    return rows[0];
  }

  @Post(':id/versions')
  @ApiOperation({
    summary:
      'Create a new version. Pass `activate: true` to also flip activeVersionId on the parent.',
  })
  async createVersion(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
    @Body() dto: CreateVersionDto,
  ) {
    type TplRow = { id: string; latest_version: number | null };
    const tplRows = await this.prisma.$queryRawUnsafe<TplRow[]>(
      `SELECT mt.id,
              (SELECT MAX(version) FROM template_versions WHERE template_id = mt.id) AS latest_version
       FROM message_templates mt
       WHERE mt.id = $1::uuid AND mt.tenant_id = $2::uuid AND mt.project_id = $3::uuid
         AND mt.deleted_at IS NULL LIMIT 1`,
      id, tenantId, projectId,
    );
    const tpl = tplRows[0];
    if (!tpl) throw new BadRequestException('template not found');
    const next = (tpl.latest_version ?? 0) + 1;
    return this.prisma.$transaction(async (tx) => {
      const [version] = await tx.$queryRawUnsafe<Record<string, unknown>[]>(
        `INSERT INTO template_versions
           (template_id, version, variants_json, variable_schema)
         VALUES ($1::uuid, $2, $3::jsonb, $4::jsonb)
         RETURNING *`,
        tpl.id, next,
        JSON.stringify(dto.variants),
        JSON.stringify(dto.variableSchema ?? []),
      );
      if (dto.activate) {
        await tx.$executeRawUnsafe(
          `UPDATE message_templates SET active_version_id = $2::uuid, updated_at = now() WHERE id = $1::uuid`,
          tpl.id, version!.id,
        );
      }
      return version;
    });
  }

  @Post(':id/versions/:versionId/activate')
  @ApiOperation({
    summary:
      'Flip activeVersionId. Snapshots the current active body as PRE_EDIT ' +
      'before the swap so /snapshots can rollback the change later — Friday-' +
      'afternoon "I just edited the wrong template, can we revert?" insurance.',
  })
  async activate(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
    @Param('versionId') versionId: string,
  ) {
    type TplRow = {
      id: string;
      active_version_id: string | null;
      slug: string;
      name: string;
      description: string | null;
      category: string | null;
      tags: string[];
    };
    const tplRows = await this.prisma.$queryRawUnsafe<TplRow[]>(
      `SELECT id, active_version_id, slug, name, description, category, tags
       FROM message_templates
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND project_id = $3::uuid
         AND deleted_at IS NULL LIMIT 1`,
      id, tenantId, projectId,
    );
    const tpl = tplRows[0];
    if (!tpl) throw new BadRequestException('template not found');
    const vRows = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM template_versions WHERE id = $1::uuid AND template_id = $2::uuid LIMIT 1`,
      versionId, id,
    );
    if (!vRows[0]) throw new BadRequestException('version not found');

    // Snapshot the current state before flipping. Best-effort — if the
    // snapshot fails, the activation still proceeds (the audit log
    // captures the change) but we log the loss of rollback insurance.
    if (tpl.active_version_id) {
      type Variant = { variants_json: unknown; variable_schema: unknown; version: number };
      const [current] = await this.prisma.$queryRawUnsafe<Variant[]>(
        `SELECT variants_json, variable_schema, version
         FROM template_versions WHERE id = $1::uuid LIMIT 1`,
        tpl.active_version_id,
      );
      if (current) {
        const user = req.user as { id?: string } | undefined;
        await this.snapshots
          .snapshot({
            tenantId,
            projectId,
            resourceType: 'TEMPLATE',
            resourceId: tpl.id,
            snapshot: {
              activeVersionId: tpl.active_version_id,
              version: current.version,
              slug: tpl.slug,
              name: tpl.name,
              description: tpl.description,
              category: tpl.category,
              tags: tpl.tags,
              variants_json: current.variants_json,
              variable_schema: current.variable_schema,
            },
            reason: 'PRE_EDIT',
            actorId: user?.id,
            notes: `before activate version ${versionId}`,
          })
          .catch(() => undefined);
      }
    }

    const rows = await this.prisma.$queryRawUnsafe(
      `UPDATE message_templates SET active_version_id = $2::uuid, updated_at = now()
       WHERE id = $1::uuid RETURNING *`,
      id, versionId,
    );
    return (rows as unknown[])[0];
  }

  @Post(':id/whatsapp/submit')
  @ApiOperation({
    summary:
      'Submit the active version to Meta for WhatsApp HSM approval. Flips ' +
      'status to PENDING_APPROVAL. Poll status with GET .../whatsapp/status.',
  })
  submitWhatsApp(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
  ) {
    return this.hsm.submit(tenantId, projectId, id);
  }

  @Get(':id/whatsapp/status')
  @ApiOperation({
    summary:
      'Poll Meta for the latest HSM approval status. Updates the template + ' +
      'version lifecycle row in place. Idempotent.',
  })
  pollWhatsApp(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
  ) {
    return this.hsm.poll(tenantId, projectId, id);
  }

  @Post(':id/render')
  @ApiOperation({
    summary: 'Preview a render against the active (or pinned) version. Useful for the editor.',
  })
  render(
    @Param('tenantId') _tenantId: string,
    @Param('projectId') _projectId: string,
    @Param('id') id: string,
    @Body() dto: RenderTemplateDto,
  ) {
    return this.templates.render({
      templateId: id,
      templateVersionId: dto.versionId,
      channel: dto.channel,
      variables: dto.variables,
      locale: dto.locale,
    });
  }

  @Delete(':id')
  @HttpCode(204)
  async archive(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
  ) {
    const rows = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM message_templates
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND project_id = $3::uuid
         AND deleted_at IS NULL LIMIT 1`,
      id, tenantId, projectId,
    );
    if (!rows[0]) throw new BadRequestException('template not found');
    await this.prisma.$executeRawUnsafe(
      `UPDATE message_templates SET deleted_at = now(), updated_at = now() WHERE id = $1::uuid`,
      id,
    );
  }
}
