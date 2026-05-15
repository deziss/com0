// Public trust portal endpoint. No auth — scoped by tenant slug, not
// id, so guessing UUIDs doesn't reveal anything.

import { Controller, Get, Param } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { TrustPortalService } from './trust-portal.service.js';

@ApiTags('trust-portal')
@Controller('trust')
export class TrustPortalController {
  constructor(private readonly trust: TrustPortalService) {}

  @Get(':slug')
  @ApiOperation({
    summary:
      'Public trust portal for a tenant — system status, certifications, sub-processors, ' +
      'last chain verification, encryption attestation. No auth; safe to embed in ' +
      '`trust.com0.dev/<slug>` for procurement teams to skim before talking to sales.',
  })
  summary(@Param('slug') slug: string) {
    return this.trust.summary(slug);
  }
}
