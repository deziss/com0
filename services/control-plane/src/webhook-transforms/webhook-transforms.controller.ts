import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  IsArray,
  IsBoolean,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import { WebhookTransformsService } from './webhook-transforms.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreateTransformDto {
  @IsString() @MaxLength(120) name!: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsString() webhookId?: string;
  @IsOptional() @IsArray() eventTypes?: string[];
}

class CreateDraftDto {
  @IsOptional() @IsString() filterExpr?: string;
  @IsObject() transformSpec!: Record<string, unknown>;
  @IsOptional() @IsString() notes?: string;
}

class SetEnabledDto {
  @IsBoolean() enabled!: boolean;
}

class TestApplyDto {
  @IsOptional() @IsString() filterExpr?: string;
  @IsObject() transformSpec!: Record<string, unknown>;
  @IsObject() body!: Record<string, unknown>;
}

class ApplyDto {
  @IsString() eventType!: string;
  @IsObject() body!: Record<string, unknown>;
  @IsOptional() @IsString() webhookId?: string;
}

@ApiTags('webhook-transforms')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/webhook-transforms')
export class WebhookTransformsController {
  constructor(private readonly transforms: WebhookTransformsService) {}

  // ---------- Transform CRUD --------------------------------------------

  @Get()
  list(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
  ) {
    return this.transforms.list(tenantId, projectId);
  }

  @Get(':id')
  get(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.transforms.get(tenantId, id);
  }

  @Post()
  @Audit('webhook_transform.create', { resourceType: 'WebhookTransform' })
  create(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: CreateTransformDto,
  ) {
    return this.transforms.create(tenantId, projectId, dto);
  }

  @Patch(':id/enabled')
  @HttpCode(204)
  @Audit('webhook_transform.set_enabled', { resourceType: 'WebhookTransform' })
  async setEnabled(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: SetEnabledDto,
  ) {
    await this.transforms.setEnabled(tenantId, id, dto.enabled);
  }

  @Delete(':id')
  @HttpCode(204)
  @Audit('webhook_transform.delete', { resourceType: 'WebhookTransform' })
  async delete(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    await this.transforms.delete(tenantId, id);
  }

  // ---------- Versions ---------------------------------------------------

  @Get(':id/versions')
  listVersions(@Param('id') id: string) {
    return this.transforms.listVersions(id);
  }

  @Post(':id/versions')
  @Audit('webhook_transform.draft', { resourceType: 'WebhookTransformVersion' })
  createDraft(@Param('id') id: string, @Body() dto: CreateDraftDto) {
    return this.transforms.createDraft(id, dto);
  }

  @Post(':id/versions/:versionId/apply')
  @Audit('webhook_transform.apply_version', { resourceType: 'WebhookTransformVersion' })
  @ApiOperation({
    summary:
      'Apply a draft version. Archives previously-applied version. Subsequent ' +
      'webhook fires use this version; in-flight retries keep using their pinned version.',
  })
  applyVersion(
    @Param('id') id: string,
    @Param('versionId') versionId: string,
  ) {
    return this.transforms.applyVersion(id, versionId);
  }

  // ---------- Dry-run + dispatcher entry --------------------------------

  @Post('test-apply')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Dashboard sandbox: try a transform against a sample event body. ' +
      'Returns the transformed body, or "dropped" if the filter rejected it.',
  })
  testApply(@Body() dto: TestApplyDto) {
    return this.transforms.testApply(dto.transformSpec, dto.filterExpr, dto.body);
  }

  @Post('apply')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Webhook-pump entry point: returns the transformed body or "dropped" ' +
      'so the pump can skip delivery.',
  })
  apply(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: ApplyDto,
  ) {
    return this.transforms.apply({
      tenantId, projectId,
      webhookId: dto.webhookId,
      eventType: dto.eventType,
      body: dto.body,
    });
  }
}
