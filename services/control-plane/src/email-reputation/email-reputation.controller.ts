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
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Max,
  Min,
} from 'class-validator';
import {
  EmailReputationService,
  type IpStatus,
  type DnsblSeverity,
  type DnsblResponseKind,
} from './email-reputation.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class AddIpDto {
  @IsString() ipAddress!: string;
  @IsOptional() @IsString() pool?: string;
  @IsOptional() @IsString() tenantId?: string;
  @IsString() region!: string;
}

class SetIpStatusDto {
  @IsIn(['ACTIVE', 'WARMUP', 'BLACKLISTED', 'RETIRED', 'SUSPENDED'])
  status!: IpStatus;
}

class AddProviderDto {
  @IsString() name!: string;
  @IsString() zone!: string;
  @IsOptional() @IsIn(['CRITICAL', 'WARNING']) severity?: DnsblSeverity;
  @IsOptional() @IsIn(['A', 'TXT', 'AAAA']) responseKind?: DnsblResponseKind;
}

class SetEnabledDto {
  @IsBoolean() enabled!: boolean;
}

class RecordSnapshotDto {
  @IsString() ipId!: string;
  @IsString() snapshotDate!: string;
  @IsInt() @Min(0) @Max(100) reputationScore!: number;
  @IsOptional() @IsNumber() bounceRate?: number;
  @IsOptional() @IsNumber() spamRate?: number;
  @IsOptional() @IsInt() @Min(0) dnsblHits?: number;
  @IsOptional() @IsObject() metadataJson?: Record<string, unknown>;
}

@ApiTags('email-reputation')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('admin/email-reputation')
export class EmailReputationController {
  constructor(private readonly rep: EmailReputationService) {}

  // ---------- Sending IPs --------------------------------------------------

  @Get('ips')
  listIps(
    @Query('pool') pool?: string,
    @Query('status') status?: IpStatus,
    @Query('tenantId') tenantId?: string,
  ) {
    return this.rep.listIps({ pool, status, tenantId });
  }

  @Post('ips')
  @Audit('email_reputation.ip.add', { resourceType: 'EmailSendingIp' })
  addIp(@Body() dto: AddIpDto) {
    return this.rep.addIp(dto);
  }

  @Post('ips/:id/status')
  @HttpCode(200)
  @Audit('email_reputation.ip.set_status', { resourceType: 'EmailSendingIp' })
  setIpStatus(@Param('id') id: string, @Body() dto: SetIpStatusDto) {
    return this.rep.setIpStatus(id, dto.status);
  }

  // ---------- DNSBL providers ----------------------------------------------

  @Get('providers')
  listProviders() {
    return this.rep.listProviders();
  }

  @Post('providers')
  @Audit('email_reputation.provider.upsert', { resourceType: 'DnsblProvider' })
  addProvider(@Body() dto: AddProviderDto) {
    return this.rep.addProvider(dto);
  }

  @Post('providers/:id/enabled')
  @HttpCode(200)
  @Audit('email_reputation.provider.set_enabled', { resourceType: 'DnsblProvider' })
  setEnabled(@Param('id') id: string, @Body() dto: SetEnabledDto) {
    return this.rep.setProviderEnabled(id, dto.enabled);
  }

  // ---------- Listings -----------------------------------------------------

  @Get('ips/:ipId/listings')
  listListings(@Param('ipId') ipId: string) {
    return this.rep.listListings(ipId);
  }

  @Get('listings/active')
  @ApiOperation({ summary: 'All currently-listed IPs across all providers.' })
  activeListings() {
    return this.rep.activeListings();
  }

  // ---------- Reputation snapshots -----------------------------------------

  @Get('ips/:ipId/snapshots')
  listSnapshots(@Param('ipId') ipId: string, @Query('limit') limit?: string) {
    return this.rep.listSnapshots(ipId, limit ? parseInt(limit, 10) : 30);
  }

  @Post('snapshots')
  @Audit('email_reputation.snapshot.record', { resourceType: 'IpReputationSnapshot' })
  recordSnapshot(@Body() dto: RecordSnapshotDto) {
    return this.rep.recordSnapshot(dto);
  }

  // ---------- Check worker -------------------------------------------------

  @Post('check-once')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Cron-callable: walk every active IP, query all enabled DNSBLs, ' +
      'record hits, auto-blacklist on CRITICAL hits.',
  })
  checkOnce() {
    return this.rep.checkOnce();
  }
}
