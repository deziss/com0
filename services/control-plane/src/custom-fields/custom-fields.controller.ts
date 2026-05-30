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
  IsBoolean,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Min,
} from 'class-validator';
import type { Request } from 'express';
import {
  CustomFieldsService,
  type FieldKind,
  type ResourceType,
} from './custom-fields.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreateFieldDto {
  @IsIn(['CONTACT', 'MESSAGE', 'CONVERSATION', 'TEMPLATE']) resourceType!: ResourceType;
  @IsString() key!: string;
  @IsString() label!: string;
  @IsOptional() @IsString() description?: string;
  @IsIn(['STRING', 'NUMBER', 'BOOLEAN', 'DATE', 'EMAIL', 'PHONE', 'URL', 'ENUM', 'MULTI_ENUM', 'JSON'])
  kind!: FieldKind;
  @IsOptional() @IsObject() constraints?: Record<string, unknown>;
  @IsOptional() @IsBoolean() required?: boolean;
  @IsOptional() @IsBoolean() indexed?: boolean;
  @IsOptional() @IsBoolean() pii?: boolean;
  @IsOptional() @IsInt() @Min(0) displayOrder?: number;
}

class ValidateDto {
  @IsIn(['CONTACT', 'MESSAGE', 'CONVERSATION', 'TEMPLATE']) resourceType!: ResourceType;
  @IsObject() values!: Record<string, unknown>;
}

@ApiTags('custom-fields')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/custom-fields')
export class CustomFieldsController {
  constructor(private readonly fields: CustomFieldsService) {}

  @Get()
  list(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Query('resourceType') resourceType?: ResourceType,
    @Query('includeArchived') includeArchived?: string,
  ) {
    return this.fields.list({
      tenantId,
      projectId,
      resourceType,
      includeArchived: includeArchived === 'true',
    });
  }

  @Post()
  @Audit('custom_field.create', { resourceType: 'CustomField' })
  create(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: CreateFieldDto,
  ) {
    const user = req.user as { id: string };
    return this.fields.create({
      tenantId,
      projectId,
      ...dto,
      createdBy: user.id,
    });
  }

  @Delete(':id')
  @Audit('custom_field.archive', { resourceType: 'CustomField' })
  archive(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.fields.archive({ tenantId, id });
  }

  @Post(':id/restore')
  @Audit('custom_field.restore', { resourceType: 'CustomField' })
  restore(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.fields.restore({ tenantId, id });
  }

  @Post('validate')
  @ApiOperation({
    summary:
      'Validate a values dict against the project\'s custom-field schema. ' +
      'Returns normalized values + a list of per-field errors. CSV import + ' +
      'form submission call this before persisting.',
  })
  validate(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: ValidateDto,
  ) {
    return this.fields.validate({
      tenantId,
      projectId,
      resourceType: dto.resourceType,
      values: dto.values,
    });
  }

  @Get('pii-keys/:resourceType')
  piiKeys(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('resourceType') resourceType: ResourceType,
  ) {
    return this.fields.piiKeysFor({ tenantId, projectId, resourceType });
  }
}
