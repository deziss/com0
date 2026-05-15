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
  IsArray,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
} from 'class-validator';
import type { Request } from 'express';
import { SavedRepliesService } from './saved-replies.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreateDto {
  @IsString() @MaxLength(120) title!: string;
  @IsString() @Matches(/^\/[a-z0-9_-]+$/) shortcut!: string;
  @IsString() @MaxLength(8000) body!: string;
  @IsOptional() @IsArray() @ArrayMaxSize(8) @IsString({ each: true }) channels?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(20) @IsString({ each: true }) tags?: string[];
  @IsOptional() @IsUUID() teamId?: string;
}

class UpdateDto {
  @IsOptional() @IsString() @MaxLength(120) title?: string;
  @IsOptional() @IsString() @MaxLength(8000) body?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(8) @IsString({ each: true }) channels?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(20) @IsString({ each: true }) tags?: string[];
  @IsOptional() @IsUUID() teamId?: string | null;
}

@ApiTags('saved-replies')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/saved-replies')
export class SavedRepliesController {
  constructor(private readonly replies: SavedRepliesService) {}

  @Get()
  @ApiOperation({ summary: 'List saved replies — sorted by usage.' })
  list(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Query('search') search?: string,
    @Query('channel') channel?: string,
    @Query('teamId') teamId?: string,
  ) {
    return this.replies.list(tenantId, projectId, { search, channel, teamId });
  }

  @Get('lookup')
  @ApiOperation({
    summary:
      'Auto-complete for the slash-command picker in the conversation pane. Returns up to 8 ' +
      'replies whose shortcut starts with the given prefix, sorted by popularity.',
  })
  lookup(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Query('prefix') prefix: string,
    @Query('channel') channel?: string,
  ) {
    return this.replies.lookup(tenantId, projectId, prefix, channel);
  }

  @Post()
  @Audit('saved_reply.create', { resourceType: 'SavedReply' })
  @ApiOperation({ summary: 'Create a saved reply.' })
  create(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: CreateDto,
  ) {
    const user = req.user as { id: string };
    return this.replies.create({ tenantId, projectId, ...dto, createdBy: user.id });
  }

  @Patch(':id')
  @Audit('saved_reply.update', { resourceType: 'SavedReply' })
  update(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
    @Body() dto: UpdateDto,
  ) {
    return this.replies.update(tenantId, projectId, id, dto);
  }

  @Delete(':id')
  @HttpCode(204)
  @Audit('saved_reply.delete', { resourceType: 'SavedReply' })
  async remove(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
  ) {
    await this.replies.remove(tenantId, projectId, id);
  }

  @Post(':id/use')
  @HttpCode(204)
  @ApiOperation({
    summary:
      'Increment the usage counter — called by the conversation pane after the operator picks ' +
      'a reply. Cheap; updates one row.',
  })
  async use(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
  ) {
    await this.replies.recordUse(tenantId, projectId, id);
  }
}
