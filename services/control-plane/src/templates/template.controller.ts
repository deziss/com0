import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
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
  ) {}

  @Post()
  @ApiOperation({ summary: 'Create a template + its initial version (activated immediately).' })
  async create(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: CreateTemplateDto,
  ) {
    const project = await this.prisma.project.findFirst({
      where: { id: projectId, tenantId, deletedAt: null },
      select: { id: true },
    });
    if (!project) throw new BadRequestException('project not found in tenant');

    return this.prisma.$transaction(async (tx) => {
      const tpl = await tx.messageTemplate.create({
        data: {
          tenantId,
          projectId,
          slug: dto.slug,
          name: dto.name,
          description: dto.description,
          category: dto.category,
          tags: dto.tags ?? [],
          status: 'DRAFT',
        },
      });
      const version = await tx.templateVersion.create({
        data: {
          templateId: tpl.id,
          version: 1,
          variantsJson: dto.variants as object,
          engine: dto.engine ?? 'HANDLEBARS',
          variableSchema: dto.variableSchema as object | undefined,
        },
      });
      return tx.messageTemplate.update({
        where: { id: tpl.id },
        data: { activeVersionId: version.id },
        include: { versions: true },
      });
    });
  }

  @Get()
  list(@Param('tenantId') tenantId: string, @Param('projectId') projectId: string) {
    return this.prisma.messageTemplate.findMany({
      where: { tenantId, projectId, deletedAt: null },
      orderBy: { updatedAt: 'desc' },
      include: { versions: { orderBy: { version: 'desc' }, take: 5 } },
    });
  }

  @Get(':id')
  async get(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
  ) {
    const tpl = await this.prisma.messageTemplate.findFirst({
      where: { id, tenantId, projectId, deletedAt: null },
      include: { versions: { orderBy: { version: 'desc' } } },
    });
    if (!tpl) throw new BadRequestException('template not found');
    return tpl;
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
    const tpl = await this.prisma.messageTemplate.findFirst({
      where: { id, tenantId, projectId, deletedAt: null },
      include: { versions: { orderBy: { version: 'desc' }, take: 1 } },
    });
    if (!tpl) throw new BadRequestException('template not found');
    const next = (tpl.versions[0]?.version ?? 0) + 1;
    return this.prisma.$transaction(async (tx) => {
      const version = await tx.templateVersion.create({
        data: {
          templateId: tpl.id,
          version: next,
          variantsJson: dto.variants as object,
          engine: dto.engine ?? 'HANDLEBARS',
          variableSchema: dto.variableSchema as object | undefined,
        },
      });
      if (dto.activate) {
        await tx.messageTemplate.update({
          where: { id: tpl.id },
          data: { activeVersionId: version.id },
        });
      }
      return version;
    });
  }

  @Post(':id/versions/:versionId/activate')
  async activate(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
    @Param('versionId') versionId: string,
  ) {
    const tpl = await this.prisma.messageTemplate.findFirst({
      where: { id, tenantId, projectId, deletedAt: null },
    });
    if (!tpl) throw new BadRequestException('template not found');
    const v = await this.prisma.templateVersion.findFirst({
      where: { id: versionId, templateId: id },
    });
    if (!v) throw new BadRequestException('version not found');
    return this.prisma.messageTemplate.update({
      where: { id },
      data: { activeVersionId: versionId, status: 'APPROVED' },
    });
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
    const tpl = await this.prisma.messageTemplate.findFirst({
      where: { id, tenantId, projectId, deletedAt: null },
    });
    if (!tpl) throw new BadRequestException('template not found');
    await this.prisma.messageTemplate.update({
      where: { id },
      data: { deletedAt: new Date(), status: 'ARCHIVED' },
    });
  }
}
