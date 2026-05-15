import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  IsArray,
  IsBoolean,
  IsIn,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
  Matches,
} from 'class-validator';
import {
  TemplateBlocksService,
  type BlockKind,
} from './template-blocks.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreateBlockDto {
  @Matches(/^[a-z][a-z0-9_]{1,63}$/, {
    message: 'name must be snake_case identifier (2-64 chars)',
  }) name!: string;
  @IsOptional() @IsString() @MaxLength(500) description?: string;
  @IsOptional() @IsIn(['HTML', 'PLAIN', 'MJML', 'MIXED']) kind?: BlockKind;
  @IsOptional() @IsString() projectId?: string;
  @IsOptional() @IsBoolean() sharedAcrossProjects?: boolean;
  @IsOptional() @IsArray() tags?: string[];
}

class CreateDraftDto {
  @IsString() body!: string;
  @IsOptional() @IsArray() variables?: unknown[];
  @IsOptional() @IsObject() sampleData?: Record<string, unknown>;
  @IsOptional() @IsString() notes?: string;
}

class PreviewDto {
  @IsString() body!: string;
  @IsOptional() @IsObject() sampleData?: Record<string, unknown>;
}

@ApiTags('template-blocks')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/template-blocks')
export class TemplateBlocksController {
  constructor(private readonly blocks: TemplateBlocksService) {}

  // ---------- Blocks -----------------------------------------------------

  @Get()
  list(
    @Param('tenantId') tenantId: string,
    @Query('projectId') projectId?: string,
  ) {
    return this.blocks.listBlocks(tenantId, projectId);
  }

  @Get(':id')
  get(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.blocks.getBlock(tenantId, id);
  }

  @Post()
  @Audit('template_block.create', { resourceType: 'TemplateBlock' })
  create(@Param('tenantId') tenantId: string, @Body() dto: CreateBlockDto) {
    return this.blocks.createBlock(tenantId, dto);
  }

  @Delete(':id')
  @HttpCode(204)
  @Audit('template_block.delete', { resourceType: 'TemplateBlock' })
  async delete(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    await this.blocks.deleteBlock(tenantId, id);
  }

  // ---------- Versions ---------------------------------------------------

  @Get(':blockId/versions')
  listVersions(@Param('blockId') blockId: string) {
    return this.blocks.listVersions(blockId);
  }

  @Post(':blockId/versions')
  @Audit('template_block.draft', { resourceType: 'TemplateBlockVersion' })
  createDraft(@Param('blockId') blockId: string, @Body() dto: CreateDraftDto) {
    return this.blocks.createDraft(blockId, dto);
  }

  @Post(':blockId/versions/:versionId/publish')
  @Audit('template_block.publish', { resourceType: 'TemplateBlockVersion' })
  @ApiOperation({
    summary:
      'Publish a draft. Archives previously-published version. Subsequent ' +
      'template renders pick up the new content; messages already in flight ' +
      'keep rendering against their pinned version.',
  })
  publish(
    @Param('blockId') blockId: string,
    @Param('versionId') versionId: string,
  ) {
    return this.blocks.publishVersion(blockId, versionId);
  }

  // ---------- Resolution / preview --------------------------------------

  @Get('resolve/:name')
  @ApiOperation({
    summary:
      'Resolve a block name to its currently published version body. ' +
      'Used by the messaging renderer; safe to call high-volume.',
  })
  resolve(
    @Param('tenantId') tenantId: string,
    @Param('name') name: string,
    @Query('projectId') projectId: string,
  ) {
    return this.blocks.resolvePublished(tenantId, projectId, name);
  }

  @Post('preview')
  @HttpCode(200)
  @ApiOperation({ summary: 'Render a draft body against sample data (dashboard preview).' })
  preview(@Body() dto: PreviewDto) {
    return { rendered: this.blocks.preview(dto.body, dto.sampleData ?? {}) };
  }
}
