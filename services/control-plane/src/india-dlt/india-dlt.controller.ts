import {
  Body,
  Controller,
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
  IsIn,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import {
  IndiaDltService,
  type EntityStatus,
  type HeaderStatus,
  type TemplateStatus,
  type EntityType,
  type HeaderType,
  type TemplateType,
} from './india-dlt.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreateEntityDto {
  @IsOptional() @IsString() projectId?: string;
  @IsString() @MaxLength(200) legalName!: string;
  @IsOptional() @IsString() @MaxLength(20) pan?: string;
  @IsOptional() @IsString() @MaxLength(20) gstin?: string;
  @IsIn(['LLC', 'PARTNERSHIP', 'PROPRIETORSHIP', 'GOVERNMENT', 'PUBLIC_LTD', 'OTHER'])
  entityType!: EntityType;
  @IsString() @MaxLength(200) contactEmail!: string;
  @IsOptional() @IsString() contactPhone?: string;
  @IsOptional() @IsString() registrar?: string;
}

class SetEntityStatusDto {
  @IsIn(['PENDING', 'VERIFIED', 'REJECTED', 'SUSPENDED', 'BLACKLISTED']) status!: EntityStatus;
  @IsOptional() @IsString() peId?: string;
  @IsOptional() @IsString() rejectionReason?: string;
}

class CreateHeaderDto {
  @IsString() entityId!: string;
  @IsString() @MaxLength(20) header!: string;
  @IsIn(['PROMO', 'TRANS', 'OTP', 'SERV']) headerType!: HeaderType;
}

class SetHeaderStatusDto {
  @IsIn(['PENDING', 'APPROVED', 'REJECTED', 'SUSPENDED']) status!: HeaderStatus;
  @IsOptional() @IsString() dltHeaderId?: string;
  @IsOptional() @IsObject() operatorStatus?: Record<string, string>;
  @IsOptional() @IsString() rejectionReason?: string;
}

class CreateTemplateDto {
  @IsString() headerId!: string;
  @IsIn(['PROMO', 'TRANS', 'OTP', 'SERVICE_IMPLICIT', 'SERVICE_EXPLICIT'])
  templateType!: TemplateType;
  @IsString() @MaxLength(1000) body!: string;
}

class SetTemplateStatusDto {
  @IsIn(['PENDING', 'APPROVED', 'REJECTED', 'SUSPENDED']) status!: TemplateStatus;
  @IsOptional() @IsString() dltTemplateId?: string;
  @IsOptional() @IsObject() operatorStatus?: Record<string, string>;
  @IsOptional() @IsString() rejectionReason?: string;
}

class ResolveSendDto {
  @IsString() header!: string;
  @IsString() body!: string;
}

@ApiTags('india-dlt')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/india-dlt')
export class IndiaDltController {
  constructor(private readonly dlt: IndiaDltService) {}

  // ---------- Entities ---------------------------------------------------

  @Get('entities')
  listEntities(@Param('tenantId') tenantId: string) {
    return this.dlt.listEntities(tenantId);
  }

  @Get('entities/:id')
  getEntity(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.dlt.getEntity(tenantId, id);
  }

  @Post('entities')
  @Audit('india_dlt.entity.create', { resourceType: 'IndiaDltEntity' })
  createEntity(@Param('tenantId') tenantId: string, @Body() dto: CreateEntityDto) {
    return this.dlt.createEntity(tenantId, dto);
  }

  @Post('entities/:id/status')
  @HttpCode(204)
  @Audit('india_dlt.entity.set_status', { resourceType: 'IndiaDltEntity' })
  async setEntityStatus(@Param('id') id: string, @Body() dto: SetEntityStatusDto) {
    await this.dlt.setEntityStatus(id, dto.status, dto);
  }

  // ---------- Headers ----------------------------------------------------

  @Get('headers')
  listHeaders(
    @Param('tenantId') tenantId: string,
    @Query('entityId') entityId?: string,
  ) {
    return this.dlt.listHeaders(tenantId, entityId);
  }

  @Post('headers')
  @Audit('india_dlt.header.create', { resourceType: 'IndiaDltHeader' })
  createHeader(@Param('tenantId') tenantId: string, @Body() dto: CreateHeaderDto) {
    return this.dlt.createHeader(tenantId, dto);
  }

  @Post('headers/:id/status')
  @HttpCode(204)
  @Audit('india_dlt.header.set_status', { resourceType: 'IndiaDltHeader' })
  async setHeaderStatus(@Param('id') id: string, @Body() dto: SetHeaderStatusDto) {
    await this.dlt.setHeaderStatus(id, dto.status, dto);
  }

  // ---------- Templates --------------------------------------------------

  @Get('templates')
  listTemplates(
    @Param('tenantId') tenantId: string,
    @Query('headerId') headerId?: string,
  ) {
    return this.dlt.listTemplates(tenantId, headerId);
  }

  @Post('templates')
  @Audit('india_dlt.template.create', { resourceType: 'IndiaDltTemplate' })
  createTemplate(@Param('tenantId') tenantId: string, @Body() dto: CreateTemplateDto) {
    return this.dlt.createTemplate(tenantId, dto);
  }

  @Post('templates/:id/status')
  @HttpCode(204)
  @Audit('india_dlt.template.set_status', { resourceType: 'IndiaDltTemplate' })
  async setTemplateStatus(@Param('id') id: string, @Body() dto: SetTemplateStatusDto) {
    await this.dlt.setTemplateStatus(id, dto.status, dto);
  }

  // ---------- Dispatcher hot-path ----------------------------------------

  @Post('resolve-for-send')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Resolve a tenant + header + body to the registered DLT template id ' +
      'so the dispatcher can attach it to the outbound SMS. Returns null if ' +
      'no approved template matches; the caller refuses to send.',
  })
  resolveForSend(@Param('tenantId') tenantId: string, @Body() dto: ResolveSendDto) {
    return this.dlt.resolveForSend({ tenantId, ...dto });
  }

  // ---------- Poll worker -----------------------------------------------

  @Post('poll-once')
  @HttpCode(200)
  pollOnce() {
    return this.dlt.pollOnce();
  }
}
