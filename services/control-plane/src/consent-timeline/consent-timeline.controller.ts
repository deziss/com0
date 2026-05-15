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
import { IsBoolean, IsIn, IsObject, IsOptional, IsString, MaxLength } from 'class-validator';
import {
  ConsentTimelineService,
  type ConsentChannel,
  type ConsentSource,
} from './consent-timeline.service.js';

class RecordDto {
  @IsIn(['EMAIL', 'SMS', 'WHATSAPP', 'PUSH', 'VOICE']) channel!: ConsentChannel;
  @IsBoolean() granted!: boolean;
  @IsIn(['CHECKBOX', 'DOUBLE_OPT_IN', 'PREFERENCE', 'OPERATOR', 'SUPPRESSION', 'DSR', 'IMPORT'])
  source!: ConsentSource;
  @IsOptional() @IsObject() evidence?: Record<string, unknown>;
  @IsOptional() @IsString() @MaxLength(160) correlatedWith?: string;
}

@ApiTags('consent')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/contacts/:contactId/consent')
export class ConsentTimelineController {
  constructor(private readonly consent: ConsentTimelineService) {}

  @Get('current')
  @ApiOperation({
    summary:
      'Latest consent verdict per channel. Backs the contact-detail tile that says "Email: ' +
      'opted-in via PREFERENCE on 2026-04-12".',
  })
  current(
    @Param('tenantId') tenantId: string,
    @Param('contactId') contactId: string,
  ) {
    return this.consent.currentForContact(tenantId, contactId);
  }

  @Get('timeline')
  @ApiOperation({
    summary:
      'Hash-chained consent history. The regulator-facing view: when did the recipient ' +
      'opt in or out, by what mechanism, and what evidence backs each event.',
  })
  timeline(
    @Param('tenantId') tenantId: string,
    @Param('contactId') contactId: string,
    @Query('channel') channel?: ConsentChannel,
    @Query('limit') limit?: string,
  ) {
    return this.consent.forContact(tenantId, contactId, {
      channel,
      limit: limit ? Number(limit) : undefined,
    });
  }

  @Post('events')
  @HttpCode(201)
  @ApiOperation({
    summary:
      'Append a consent event. Hot path for the preference center, STOP-reply handler, DSR ' +
      'service, and dashboard operator changes. Updates Contact flags in the same txn.',
  })
  record(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('contactId') contactId: string,
    @Body() dto: RecordDto,
  ) {
    return this.consent.record({ tenantId, projectId, contactId, ...dto });
  }

  @Get('verify-chain')
  @ApiOperation({
    summary:
      'Verify the hash chain for this contact\'s consent history. Returns ok=false + the ' +
      'first-broken row id if anything was tampered. Auditor-grade proof.',
  })
  verify(
    @Param('tenantId') tenantId: string,
    @Param('contactId') contactId: string,
  ) {
    return this.consent.verifyChain(tenantId, contactId);
  }
}
