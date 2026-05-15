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
  IsIn,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator';
import type { Request } from 'express';
import { PromptLibraryService, type PromptCategory } from './prompt-library.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreateDto {
  @IsString() @Matches(/^[a-z][a-z0-9/_-]{1,79}$/) slug!: string;
  @IsString() @MaxLength(120) name!: string;
  @IsIn(['SUPPORT', 'SALES', 'OPS', 'CONTENT', 'SAFETY', 'ROUTING', 'ANALYTICS', 'TRANSLATION'])
  category!: PromptCategory;
  @IsOptional() @IsString() @MaxLength(500) description?: string;
  @IsString() @MaxLength(64 * 1024) systemPrompt!: string;
  @IsOptional() @IsArray() @ArrayMaxSize(40) @IsString({ each: true }) suggestedTools?: string[];
  @IsOptional() @IsString() @MaxLength(120) suggestedModel?: string;
}

class UpdateDto {
  @IsOptional() @IsString() @MaxLength(120) name?: string;
  @IsOptional() @IsString() @MaxLength(500) description?: string | null;
  @IsOptional() @IsString() @MaxLength(64 * 1024) systemPrompt?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(40) @IsString({ each: true }) suggestedTools?: string[];
  @IsOptional() @IsString() @MaxLength(120) suggestedModel?: string | null;
}

@ApiTags('prompt-library')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/prompt-library')
export class PromptLibraryController {
  constructor(private readonly library: PromptLibraryService) {}

  @Get()
  @ApiOperation({
    summary:
      'List built-in + tenant-authored prompts. When a tenant has cloned a built-in, the ' +
      'tenant\'s copy hides the source from the picker so the operator sees one row per ' +
      'concept. `?category=SUPPORT` narrows the list.',
  })
  list(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Query('category') category?: PromptCategory,
  ) {
    return this.library.list({ tenantId, projectId, category });
  }

  @Get(':id')
  get(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.library.get(tenantId, id);
  }

  @Post()
  @Audit('prompt_library.create', { resourceType: 'PromptLibraryEntry' })
  create(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: CreateDto,
  ) {
    const user = req.user as { id: string };
    return this.library.create({ tenantId, projectId, ...dto, createdBy: user.id });
  }

  @Patch(':id')
  @Audit('prompt_library.update', { resourceType: 'PromptLibraryEntry' })
  @ApiOperation({
    summary:
      'Edit a tenant entry. Built-ins are read-only; you must clone first. The cloned-from ' +
      'pointer survives so operators can diff against the canonical version later.',
  })
  update(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: UpdateDto,
  ) {
    return this.library.update(tenantId, id, dto);
  }

  @Delete(':id')
  @HttpCode(204)
  @Audit('prompt_library.delete', { resourceType: 'PromptLibraryEntry' })
  async remove(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    await this.library.remove(tenantId, id);
  }

  @Post(':id/clone')
  @Audit('prompt_library.clone', { resourceType: 'PromptLibraryEntry' })
  @ApiOperation({
    summary:
      'Clone a built-in (or another tenant entry) into this project. The clone gets a fresh ' +
      'slug + the cloned-from pointer so the dashboard can show "diff vs source" later.',
  })
  clone(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') sourceId: string,
  ) {
    const user = req.user as { id: string };
    return this.library.clone({ tenantId, projectId, sourceId, createdBy: user.id });
  }
}
