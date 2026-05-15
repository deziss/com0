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
import { IsBoolean, IsIn, IsObject, IsOptional, IsString, MaxLength } from 'class-validator';
import { ProviderCredentialsService, type ProviderKind } from './provider-credentials.service.js';
import { Audit } from '../audit/audit.interceptor.js';

const PROVIDERS = [
  'twilio', 'vonage', 'plivo',
  'sendgrid', 'mailgun', 'postmark', 'ses',
  'meta-whatsapp', '360dialog',
  'telnyx', 'fcm', 'apns', 'gupshup', 'msg91',
] as const;

class CreateDto {
  @IsIn(PROVIDERS) provider!: ProviderKind;
  @IsString() @MaxLength(80) name!: string;
  @IsObject() creds!: Record<string, unknown>;
}

class UpdateDto {
  @IsOptional() @IsString() @MaxLength(80) name?: string;
  @IsOptional() @IsBoolean() enabled?: boolean;
  @IsOptional() @IsObject() creds?: Record<string, unknown>;
}

@ApiTags('provider-credentials')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/provider-credentials')
export class ProviderCredentialsController {
  constructor(private readonly creds: ProviderCredentialsService) {}

  @Get()
  @ApiOperation({
    summary:
      'List provider credentials. Only metadata is ever returned — secrets are envelope-' +
      'encrypted under the tenant DEK and decrypted only by the dispatcher at send time.',
  })
  list(@Param('tenantId') tenantId: string, @Param('projectId') projectId: string) {
    return this.creds.list(tenantId, projectId);
  }

  @Post()
  @Audit('provider_credentials.create', { resourceType: 'ProviderCredential' })
  @ApiOperation({
    summary:
      'Add a new provider credential. The provider-specific shape is validated against the ' +
      'allowed-fields list — operators get a 400 with the missing field name instead of a ' +
      'runtime failure on the next send.',
  })
  create(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: CreateDto,
  ) {
    return this.creds.create({ tenantId, projectId, ...dto });
  }

  @Patch(':id')
  @Audit('provider_credentials.update', { resourceType: 'ProviderCredential' })
  update(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
    @Body() dto: UpdateDto,
  ) {
    return this.creds.update(tenantId, projectId, id, dto);
  }

  @Delete(':id')
  @HttpCode(204)
  @Audit('provider_credentials.delete', { resourceType: 'ProviderCredential' })
  async remove(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
  ) {
    await this.creds.remove(tenantId, projectId, id);
  }
}
