import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Req,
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
} from 'class-validator';
import type { Request } from 'express';
import { SsoService, type SsoProtocol, type SsoStatus } from './sso.service.js';
import { Audit } from '../audit/audit.interceptor.js';
import { StepUp } from '../step-up-auth/step-up.guard.js';

class CreateSsoDto {
  @IsString() @MaxLength(120) name!: string;
  @IsIn(['SAML', 'OIDC']) protocol!: SsoProtocol;
  @IsOptional() @IsString() idpMetadataUrl?: string;
  @IsOptional() @IsString() idpMetadataXml?: string;
  @IsOptional() @IsString() assertionConsumerUrl?: string;
  @IsOptional() @IsObject() attributeMap?: Record<string, string>;
  @IsOptional() @IsString() issuerUrl?: string;
  @IsOptional() @IsString() clientId?: string;
  @IsOptional() @IsString() clientSecret?: string;
  @IsOptional() @IsArray() scopes?: string[];
  @IsOptional() @IsBoolean() jitProvisioning?: boolean;
  @IsOptional() @IsString() jitDefaultRole?: string;
  @IsOptional() @IsString() domainHint?: string;
}

class UpdateSsoDto {
  @IsOptional() @IsString() @MaxLength(120) name?: string;
  @IsOptional() @IsIn(['ACTIVE', 'TESTING', 'DISABLED']) status?: SsoStatus;
  @IsOptional() @IsString() idpMetadataUrl?: string;
  @IsOptional() @IsString() idpMetadataXml?: string;
  @IsOptional() @IsObject() attributeMap?: Record<string, string>;
  @IsOptional() @IsString() issuerUrl?: string;
  @IsOptional() @IsString() clientId?: string;
  @IsOptional() @IsString() clientSecret?: string;
  @IsOptional() @IsArray() scopes?: string[];
  @IsOptional() @IsBoolean() jitProvisioning?: boolean;
  @IsOptional() @IsString() jitDefaultRole?: string;
  @IsOptional() @IsString() domainHint?: string;
}

@ApiTags('sso')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/sso')
export class SsoController {
  constructor(private readonly sso: SsoService) {}

  @Get()
  @ApiOperation({ summary: 'List SSO configurations for the tenant.' })
  list(@Param('tenantId') tenantId: string) {
    return this.sso.list(tenantId);
  }

  @Get(':id')
  get(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.sso.get(tenantId, id);
  }

  @Post()
  @StepUp('sso.create', { type: 'SsoConfig' })
  @Audit('sso.create', { resourceType: 'SsoConfig' })
  @ApiOperation({
    summary:
      'Create a SAML or OIDC SSO config. Starts in TESTING status so the ' +
      'operator can verify login works before enforcing. Step-up required.',
  })
  create(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Body() dto: CreateSsoDto,
  ) {
    const user = req.user as { id: string };
    return this.sso.create({ ...dto, tenantId, createdBy: user.id });
  }

  @Patch(':id')
  @StepUp('sso.update', { resourceFrom: 'params.id', type: 'SsoConfig' })
  @Audit('sso.update', { resourceType: 'SsoConfig' })
  update(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: UpdateSsoDto,
  ) {
    return this.sso.update({ tenantId, id, ...dto });
  }

  @Delete(':id')
  @StepUp('sso.delete', { resourceFrom: 'params.id', type: 'SsoConfig' })
  @Audit('sso.delete', { resourceType: 'SsoConfig' })
  delete(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.sso.delete(tenantId, id);
  }

  @Post(':id/enforce')
  @HttpCode(204)
  @StepUp('sso.enforce', { resourceFrom: 'params.id', type: 'SsoConfig' })
  @Audit('sso.enforce', { resourceType: 'SsoConfig' })
  @ApiOperation({
    summary:
      'Enforce SSO — password-based login will be rejected for all members ' +
      'of this tenant. Requires the config to be ACTIVE. Reversible via ' +
      'POST /unenforce (SUPERADMIN can always break glass). Step-up required.',
  })
  enforce(@Req() req: Request, @Param('tenantId') tenantId: string, @Param('id') id: string) {
    const user = req.user as { id: string };
    return this.sso.enforce(tenantId, id, user.id);
  }

  @Post(':id/unenforce')
  @HttpCode(204)
  @StepUp('sso.unenforce', { resourceFrom: 'params.id', type: 'SsoConfig' })
  @Audit('sso.unenforce', { resourceType: 'SsoConfig' })
  unenforce(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.sso.unenforce(tenantId, id);
  }
}
