// Send-time recommendation endpoint.

import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { SendTimeService } from './send-time.service.js';

@ApiTags('send-time')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/contacts/:contactId/send-time')
export class SendTimeController {
  constructor(private readonly sendTime: SendTimeService) {}

  @Get()
  @ApiOperation({
    summary:
      'Recommend the best hour-of-day to send to this contact, scoped to a channel. Returns ' +
      'the histogram, the best hour in the contact\'s local timezone, and an ISO timestamp ' +
      'you can pass straight into `scheduledFor` on the next send.',
  })
  recommend(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('contactId') contactId: string,
    @Query('channel') channel: 'EMAIL' | 'SMS' | 'WHATSAPP' | 'PUSH' = 'EMAIL',
  ) {
    return this.sendTime.recommend({ tenantId, projectId, contactId, channel });
  }
}
