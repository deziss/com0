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
  IsArray,
  IsBoolean,
  IsIn,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
} from 'class-validator';
import {
  OptinFormsService,
  type FormStatus,
  type SubmissionStatus,
} from './optin-forms.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreateFormDto {
  @IsString() projectId!: string;
  @IsOptional() @IsString() slug?: string;
  @IsString() name!: string;
  @IsOptional() @IsArray() channels?: string[];
  @IsOptional() @IsArray() fieldsJson?: unknown[];
  @IsOptional() @IsObject() brandingJson?: Record<string, unknown>;
  @IsOptional() @IsString() legalText?: string;
  @IsOptional() @IsBoolean() doubleOptin?: boolean;
  @IsOptional() @IsUUID() confirmationTemplateId?: string;
  @IsOptional() @IsString() successRedirectUrl?: string;
  @IsOptional() @IsString() customDomain?: string;
}

class SetStatusDto {
  @IsIn(['ACTIVE','DRAFT','ARCHIVED']) status!: FormStatus;
}

class SubmitFormDto {
  @IsObject() fieldValues!: Record<string, unknown>;
  @IsOptional() @IsString() ipAddressEnc?: string;
  @IsOptional() @IsString() referrerUrl?: string;
  @IsOptional() @IsString() userAgentHash?: string;
  @IsOptional() @IsUUID() contactId?: string;
  @IsOptional() @IsArray() consentedChannels?: string[];
}

// ---------- Tenant: form management -------------------------------------

@ApiTags('optin-forms')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/optin-forms')
export class OptinFormsController {
  constructor(private readonly svc: OptinFormsService) {}

  @Get()
  list(
    @Param('tenantId') tenantId: string,
    @Query('projectId') projectId: string,
    @Query('status') status?: FormStatus,
  ) {
    return this.svc.listForms(tenantId, projectId, status);
  }

  @Get(':id')
  get(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.svc.getForm(id, tenantId);
  }

  @Post()
  @Audit('optin_form.create', { resourceType: 'OptinForm' })
  create(@Param('tenantId') tenantId: string, @Body() dto: CreateFormDto) {
    return this.svc.createForm({ tenantId, ...dto });
  }

  @Post(':id/status')
  @HttpCode(200)
  @Audit('optin_form.set_status', { resourceType: 'OptinForm' })
  setStatus(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: SetStatusDto,
  ) {
    return this.svc.setStatus(id, tenantId, dto.status);
  }

  @Get(':id/submissions')
  listSubmissions(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Query('status') status?: SubmissionStatus,
    @Query('limit') limit?: string,
  ) {
    return this.svc.listSubmissions(id, tenantId, status, limit ? parseInt(limit, 10) : 50);
  }
}

// ---------- Public: form submission (no JWT — end-user facing) ----------

@ApiTags('optin-forms')
@Controller('public/optin-forms')
export class OptinFormsPublicController {
  constructor(private readonly svc: OptinFormsService) {}

  @Post(':tenantId/:slug/submit')
  @HttpCode(200)
  @ApiOperation({ summary: 'End-user submits an opt-in form. No auth required.' })
  submit(
    @Param('tenantId') tenantId: string,
    @Param('slug') slug: string,
    @Body() dto: SubmitFormDto,
  ) {
    return this.svc.getFormBySlug(tenantId, slug).then((form) =>
      this.svc.submit({ tenantId, formId: form['id'] as string, ...dto }),
    );
  }

  @Get('confirm/:token')
  @HttpCode(200)
  @ApiOperation({ summary: 'End-user clicks confirmation link from double opt-in email.' })
  confirm(@Param('token') token: string) {
    return this.svc.confirm(token);
  }
}

// ---------- Internal: cron sweep -----------------------------------------

@ApiTags('optin-forms')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('internal/optin-forms')
export class OptinFormsInternalController {
  constructor(private readonly svc: OptinFormsService) {}

  @Post('sweep-expired')
  @HttpCode(200)
  sweepExpired() {
    return this.svc.sweepExpiredTokens();
  }
}
