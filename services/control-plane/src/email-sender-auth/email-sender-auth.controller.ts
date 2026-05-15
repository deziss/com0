import {
  Body,
  Controller,
  Delete,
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
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { EmailSenderAuthService } from './email-sender-auth.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class AddDomainDto {
  @Matches(/^[a-z0-9.-]+\.[a-z]{2,}$/i) domain!: string;
  @IsOptional() @IsString() projectId?: string;
  @IsOptional() @IsIn([1024, 2048]) bitLength?: 1024 | 2048;
}

class ApplyObservationsDto {
  @IsOptional() @IsString() spf?: string;
  @IsOptional() @IsString() dkim?: string;
  @IsOptional() @IsString() dmarc?: string;
}

class RotateKeyDto {
  @IsOptional() @IsIn([1024, 2048]) bitLength?: 1024 | 2048;
}

class IngestDmarcDto {
  @IsString() reportingOrg!: string;
  @IsString() reportId!: string;
  @IsString() rangeBegin!: string;
  @IsString() rangeEnd!: string;
  @IsArray() records!: Array<{
    ip: string; count: number;
    spfPass: boolean; dkimPass: boolean;
    dmarcPass: boolean; disposition: string;
  }>;
}

@ApiTags('email-sender-auth')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/email-sender-auth')
export class EmailSenderAuthController {
  constructor(private readonly auth: EmailSenderAuthService) {}

  // ---------- Domains ----------------------------------------------------

  @Get('domains')
  listDomains(@Param('tenantId') tenantId: string) {
    return this.auth.listDomains(tenantId);
  }

  @Get('domains/:id')
  getDomain(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.auth.getDomain(tenantId, id);
  }

  @Post('domains')
  @Audit('email_sender_auth.add_domain', { resourceType: 'EmailSenderDomain' })
  @ApiOperation({
    summary:
      'Register a sending domain. Returns the SPF/DKIM/DMARC records the ' +
      'tenant must publish to complete verification.',
  })
  addDomain(@Param('tenantId') tenantId: string, @Body() dto: AddDomainDto) {
    return this.auth.addDomain(tenantId, dto);
  }

  @Get('domains/:id/dns-instructions')
  dnsInstructions(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.auth.getDnsInstructions(tenantId, id);
  }

  @Delete('domains/:id')
  @HttpCode(204)
  @Audit('email_sender_auth.delete_domain', { resourceType: 'EmailSenderDomain' })
  async deleteDomain(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    await this.auth.deleteDomain(tenantId, id);
  }

  // ---------- Verification -----------------------------------------------

  @Post('domains/:id/observations')
  @ApiOperation({
    summary:
      'Apply DNS observations to a domain. Called by the poll worker after ' +
      'resolving TXT records; can also be triggered manually for testing.',
  })
  applyObservations(@Param('id') id: string, @Body() dto: ApplyObservationsDto) {
    return this.auth.applyObservations(id, dto);
  }

  // ---------- DKIM keys --------------------------------------------------

  @Get('domains/:id/keys')
  listKeys(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.auth.listKeys(tenantId, id);
  }

  @Post('domains/:id/keys/rotate')
  @Audit('email_sender_auth.rotate_key', { resourceType: 'DkimKey' })
  @ApiOperation({
    summary:
      'Generate a new DKIM keypair with a fresh selector. Publish it ' +
      'alongside the active key, then call /observations to verify; the ' +
      'old key auto-retires once the new one verifies.',
  })
  rotate(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: RotateKeyDto,
  ) {
    return this.auth.rotateKey(tenantId, id, dto.bitLength ?? 2048);
  }

  @Post('keys/:keyId/retire')
  @HttpCode(204)
  @Audit('email_sender_auth.retire_key', { resourceType: 'DkimKey' })
  async retireKey(@Param('keyId') keyId: string) {
    await this.auth.retireKey(keyId);
  }

  // ---------- DMARC reports ----------------------------------------------

  @Get('domains/:id/dmarc-reports')
  listDmarcReports(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Query('days') days?: string,
  ) {
    return this.auth.listDmarcReports(tenantId, id, days ? Number(days) : 30);
  }

  @Post('domains/:id/dmarc-reports')
  @HttpCode(204)
  @ApiOperation({
    summary: 'Ingest a parsed DMARC aggregate report (rua) into the timeline.',
  })
  async ingestDmarc(@Param('id') id: string, @Body() dto: IngestDmarcDto) {
    await this.auth.ingestDmarcReport({ domainId: id, ...dto });
  }
}
