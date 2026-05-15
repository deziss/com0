// Quiet-hours preview endpoint. The dispatcher consumes the service
// directly; this controller is operator-facing — useful for the
// "would this send go through right now?" simulator on the channels
// page, and for the rules listing.

import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { QuietHoursService, type Channel } from './quiet-hours.service.js';

@ApiTags('quiet-hours')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/quiet-hours')
export class QuietHoursController {
  constructor(private readonly quietHours: QuietHoursService) {}

  @Get('rules')
  @ApiOperation({
    summary:
      'List the country-rule catalog. Lets the dashboard render which jurisdictions apply to ' +
      'the recipients you typically send to, and which rules are no-bypass.',
  })
  rules() {
    return this.quietHours.listRules();
  }

  @Get('preview')
  @ApiOperation({
    summary:
      'Decide whether a simulated send is inside the recipient\'s quiet-hours window. ' +
      'Returns the same shape the dispatcher uses, so the dashboard preview matches reality.',
  })
  preview(
    @Param('tenantId') tenantId: string,
    @Query('projectId') projectId: string,
    @Query('channel') channel: Channel,
    @Query('to') recipientIdentifier: string,
    @Query('contactId') contactId?: string,
    @Query('at') nowIsoOverride?: string,
  ) {
    return this.quietHours.decide({
      tenantId,
      projectId,
      channel,
      recipientIdentifier,
      contactId,
      nowIsoOverride,
    });
  }
}
