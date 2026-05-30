import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Min,
} from 'class-validator';
import type { Request } from 'express';
import {
  MediaLibraryService,
  type MediaKind,
} from './media-library.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreateFolderDto {
  @IsOptional() @IsUUID() parentId?: string;
  @IsString() name!: string;
}

class RegisterItemDto {
  @IsOptional() @IsUUID() folderId?: string;
  @IsUUID() storageObjectId!: string;
  @IsString() name!: string;
  @IsIn(['IMAGE', 'GIF', 'VIDEO', 'AUDIO', 'DOCUMENT']) kind!: MediaKind;
  @IsString() mimeType!: string;
  @IsInt() @Min(0) bytes!: number;
  @IsOptional() @IsInt() @Min(0) widthPx?: number;
  @IsOptional() @IsInt() @Min(0) heightPx?: number;
  @IsOptional() @IsInt() @Min(0) durationMs?: number;
  @IsString() contentSha256!: string;
  @IsOptional() @IsArray() tags?: string[];
  @IsOptional() @IsString() altText?: string;
}

class RetagDto {
  @IsArray() tags!: string[];
}

class ReferenceDto {
  @IsString() resourceType!: string;
  @IsUUID() resourceId!: string;
  @IsOptional() @IsString() context?: string;
}

@ApiTags('media-library')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/media-library')
export class MediaLibraryController {
  constructor(private readonly media: MediaLibraryService) {}

  @Get('folders')
  listFolders(@Param('tenantId') tenantId: string) {
    return this.media.listFolders(tenantId);
  }

  @Post('folders')
  @Audit('media_library.folder.create', { resourceType: 'MediaFolder' })
  createFolder(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Body() dto: CreateFolderDto,
  ) {
    const user = req.user as { id: string };
    return this.media.createFolder({ tenantId, ...dto, createdBy: user.id });
  }

  @Get('items')
  list(
    @Param('tenantId') tenantId: string,
    @Query('folderId') folderId?: string,
    @Query('tag') tag?: string,
    @Query('kind') kind?: MediaKind,
    @Query('includeArchived') includeArchived?: string,
  ) {
    const folderArg =
      folderId === 'null' ? null : folderId === undefined ? undefined : folderId;
    return this.media.listItems({
      tenantId,
      folderId: folderArg as string | null | undefined,
      tag,
      kind,
      includeArchived: includeArchived === 'true',
    });
  }

  @Post('items')
  @Audit('media_library.item.register', { resourceType: 'MediaItem' })
  @ApiOperation({
    summary:
      'Register an upload into the catalog. Content-sha256 dedup means ' +
      're-uploading the same bytes returns the existing item.',
  })
  register(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Body() dto: RegisterItemDto,
  ) {
    const user = req.user as { id: string };
    return this.media.registerItem({ tenantId, ...dto, createdBy: user.id });
  }

  @Get('items/:id')
  get(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.media.getItem({ tenantId, id });
  }

  @Post('items/:id/tags')
  @Audit('media_library.item.retag', { resourceType: 'MediaItem' })
  retag(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: RetagDto,
  ) {
    return this.media.retag({ tenantId, id, tags: dto.tags });
  }

  @Delete('items/:id')
  @Audit('media_library.item.archive', { resourceType: 'MediaItem' })
  @ApiOperation({
    summary:
      'Archive an item. Refused with 409 if reference_count > 0 — the ' +
      'caller has to remove all references first.',
  })
  archive(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.media.archive({ tenantId, id });
  }

  @Post('items/:id/references')
  addReference(
    @Param('tenantId') tenantId: string,
    @Param('id') itemId: string,
    @Body() dto: ReferenceDto,
  ) {
    return this.media.addReference({ tenantId, itemId, ...dto });
  }

  @Delete('items/:id/references')
  removeReference(
    @Param('tenantId') tenantId: string,
    @Param('id') itemId: string,
    @Body() dto: ReferenceDto,
  ) {
    return this.media.removeReference({ tenantId, itemId, ...dto });
  }

  @Get('items/:id/references')
  references(@Param('tenantId') tenantId: string, @Param('id') itemId: string) {
    return this.media.referencesForItem({ tenantId, itemId });
  }
}
