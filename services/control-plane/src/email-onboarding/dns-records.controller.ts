// Email DNS onboarding endpoints. Mounted under the project so the
// dashboard's Channels page can wire DKIM/SPF/DMARC alongside the
// rest of the sender identity surface.

import { Body, Controller, Get, Param, Post, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { IsString, Matches } from 'class-validator';
import type { Response } from 'express';
import { DnsRecordsService } from './dns-records.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class AddDomainDto {
  @IsString()
  @Matches(/^[a-z0-9.-]+\.[a-z]{2,}$/i, { message: 'must be a valid hostname' })
  domain!: string;
}

@ApiTags('email-onboarding')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/email-domains')
export class DnsRecordsController {
  constructor(private readonly dns: DnsRecordsService) {}

  @Post()
  @Audit('email_domain.add', { resourceType: 'SenderIdentity' })
  @ApiOperation({
    summary:
      'Add an email sending domain. Generates the DKIM keypair + selector immediately so the ' +
      'operator can paste records into DNS without waiting on a follow-up call. The dns-verifier ' +
      'worker starts polling within 60s.',
  })
  add(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: AddDomainDto,
  ) {
    return this.dns.addDomain({ tenantId, projectId, domain: dto.domain });
  }

  @Get(':senderId/dns')
  @ApiOperation({
    summary:
      'Get the live DNS records, status, and next-step hint for a sender domain. The dashboard ' +
      'polls this every few seconds while the operator pastes records into their DNS provider.',
  })
  state(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('senderId') senderId: string,
  ) {
    return this.dns.state(tenantId, projectId, senderId);
  }

  @Post(':senderId/dns/recheck')
  @ApiOperation({
    summary:
      'Force a DNS re-check ahead of the verifier\'s next sweep. The operator presses this ' +
      'after pasting records so they see the result immediately rather than waiting up to 60s.',
  })
  recheck(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('senderId') senderId: string,
  ) {
    return this.dns.forceCheck(tenantId, projectId, senderId);
  }

  @Get(':senderId/dns/zone-file')
  @ApiOperation({
    summary:
      'Download a zone-file fragment customers can paste into Cloudflare / Route53 / etc. ' +
      'BIND-format with TXT chunks correctly split for RFC 1035.',
  })
  async zone(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('senderId') senderId: string,
    @Res() res: Response,
  ) {
    const text = await this.dns.zoneFile(tenantId, projectId, senderId);
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="com0-email-${senderId}.zone"`,
    );
    res.send(text);
  }
}
