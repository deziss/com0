import {
  Body,
  Controller,
  Get,
  Headers,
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
import { BotVerificationService } from '../bot-verification/bot-verification.service.js';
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
  // One-shot token from bot-verification. Required for ACTIVE forms;
  // skipped only when bot-verification config is disabled tenant-wide.
  @IsOptional() @IsString() botVerificationToken?: string;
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
  constructor(
    private readonly svc: OptinFormsService,
    private readonly bot: BotVerificationService,
  ) {}

  @Post(':tenantId/:slug/submit')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'End-user submits an opt-in form. No JWT — gated by a one-shot ' +
      'bot-verification token. Front-end calls /tenants/:tenantId/' +
      'bot-verification/issue first, clears the resulting challenge (or ' +
      'gets a token immediately for HEURISTIC-PASS), then includes the ' +
      'token here in `botVerificationToken`. The token is consumed atomically.',
  })
  async submit(
    @Param('tenantId') tenantId: string,
    @Param('slug') slug: string,
    @Body() dto: SubmitFormDto,
    @Headers('x-forwarded-for') forwardedFor?: string,
    @Headers('user-agent') ua?: string,
  ) {
    // Gate on bot-verification. We pass the token to `verify()` which
    // throws on invalid/expired. Captured signals (IP, UA) are not used
    // here — the original /issue call already scored them; verify only
    // checks the token's validity + one-shot consumption.
    if (dto.botVerificationToken) {
      await this.bot.verify({ token: dto.botVerificationToken });
    } else {
      // No token supplied. Fall back to an inline HEURISTIC check that
      // returns immediately for low-risk submissions and throws 401 with
      // a challenge spec otherwise — gives the front-end the option to
      // skip the explicit issue/clear roundtrip for benign traffic.
      const issue = await this.bot.issue({
        tenantId,
        projectId: await this.resolveProjectId(tenantId, slug),
        ipAddress: forwardedFor?.split(',')[0]?.trim(),
        userAgent: ua,
      });
      if (issue.challenge.state !== 'PASSED' || !issue.token) {
        // Translate to 401 with the challenge spec so the client can
        // render the visible/invisible challenge and retry.
        const err: any = new Error('bot_verification_required');
        err.status = 401;
        err.response = {
          error: 'bot_verification_required',
          challengeId: issue.challenge.id,
          clientSpec: issue.clientSpec,
        };
        throw err;
      }
      // Inline pass — consume the freshly-issued token.
      await this.bot.verify({ token: issue.token });
    }
    const form = await this.svc.getFormBySlug(tenantId, slug);
    return this.svc.submit({ tenantId, formId: form['id'] as string, ...dto });
  }

  private async resolveProjectId(_tenantId: string, slug: string): Promise<string> {
    const form = await this.svc.getFormBySlug(_tenantId, slug);
    return form['projectId'] as string;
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
