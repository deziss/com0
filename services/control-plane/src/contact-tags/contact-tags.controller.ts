import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
} from 'class-validator';
import type { Request } from 'express';
import { ContactTagsService, type TagKind, type TagSource } from './contact-tags.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreateDto {
  @IsString() @Matches(/^[a-z][a-z0-9_-]{0,40}$/) slug!: string;
  @IsString() @MaxLength(80) displayName!: string;
  @IsOptional() @IsString() @MaxLength(280) description?: string;
  @IsOptional() @IsString() @Matches(/^#[0-9a-f]{6}$/i) color?: string;
  @IsOptional() @IsIn(['manual', 'auto']) kind?: TagKind;
}

class UpdateDto {
  @IsOptional() @IsString() @MaxLength(80) displayName?: string;
  @IsOptional() @IsString() @MaxLength(280) description?: string | null;
  @IsOptional() @IsString() @Matches(/^#[0-9a-f]{6}$/i) color?: string | null;
}

class BulkApplyDto {
  @IsString() tagSlug!: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(5000) @IsUUID(undefined, { each: true })
  contactIds!: string[];
}

class BulkRemoveDto {
  @IsString() tagSlug!: string;
  @IsOptional() @IsIn(['OPERATOR', 'WORKFLOW', 'AGENT', 'IMPORT']) kind?: TagSource;
}

@ApiTags('contact-tags')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/contact-tags')
export class ContactTagsController {
  constructor(private readonly tags: ContactTagsService) {}

  @Get()
  @ApiOperation({ summary: 'List tags + per-tag contact counts.' })
  list(@Param('tenantId') tenantId: string, @Param('projectId') projectId: string) {
    return this.tags.list(tenantId, projectId);
  }

  @Post()
  @Audit('contact_tag.create', { resourceType: 'ContactTag' })
  create(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: CreateDto,
  ) {
    return this.tags.create({ tenantId, projectId, ...dto });
  }

  @Patch(':id')
  @Audit('contact_tag.update', { resourceType: 'ContactTag' })
  update(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: UpdateDto,
  ) {
    return this.tags.update(tenantId, id, dto);
  }

  @Delete(':id')
  @HttpCode(204)
  @Audit('contact_tag.delete', { resourceType: 'ContactTag' })
  async remove(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    await this.tags.remove(tenantId, id);
  }

  @Get(':slug/contacts')
  @ApiOperation({
    summary:
      'Reverse lookup — every contact carrying this tag, paged by `applied_at`. Backs the ' +
      'dashboard\'s tag-detail drawer + the smart-segment "tag = X" predicate.',
  })
  contactsWithTag(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('slug') slug: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    return this.tags.contactsWithTag(tenantId, projectId, slug, {
      limit: limit ? Number(limit) : undefined,
      cursor,
    });
  }

  @Post('bulk/apply')
  @Audit('contact_tag.bulk_apply', { resourceType: 'ContactTag' })
  @ApiOperation({
    summary:
      'Apply a tag to every contact in `contactIds`. Idempotent — already-tagged contacts ' +
      'are silently skipped. Returns the count of *new* assignments so the dashboard can ' +
      'render an honest "Tagged N new contacts" message.',
  })
  bulkApply(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: BulkApplyDto,
  ) {
    const user = req.user as { id: string };
    return this.tags.bulkApply({
      tenantId,
      projectId,
      tagSlug: dto.tagSlug,
      contactIds: dto.contactIds,
      appliedById: user.id,
    });
  }

  @Post('bulk/remove')
  @Audit('contact_tag.bulk_remove', { resourceType: 'ContactTag' })
  @ApiOperation({
    summary:
      'Strip a tag from every contact carrying it. The optional `kind` filter is the ' +
      'safety belt for "wipe stale agent tags without touching my VIP labels".',
  })
  bulkRemove(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: BulkRemoveDto,
  ) {
    return this.tags.bulkRemoveByTag({
      tenantId,
      projectId,
      tagSlug: dto.tagSlug,
      kind: dto.kind,
    });
  }
}
