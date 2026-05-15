// Status / incidents endpoints — split between public (no auth) and
// admin (operator JWT). The public surface backs the hosted status page
// and the email-subscribe flow; the admin surface is what dashboard
// operators use to declare + update incidents.

import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  IsArray,
  IsEmail,
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import type { Request } from 'express';
import { IncidentsService, type IncidentStatus, type IncidentSeverity } from './incidents.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreateIncidentDto {
  @IsString() @MaxLength(160) title!: string;
  @IsOptional() @IsString() @MaxLength(2000) summary?: string;
  @IsOptional() @IsIn(['MINOR', 'MAJOR', 'CRITICAL', 'MAINTENANCE'])
  severity?: IncidentSeverity;
  @IsOptional() @IsArray() @IsString({ each: true })
  affectedComponents?: string[];
  @IsString() @MaxLength(4000) initialUpdate!: string;
}

class UpdateIncidentDto {
  @IsIn(['INVESTIGATING', 'IDENTIFIED', 'MONITORING', 'RESOLVED', 'POSTMORTEM'])
  status!: IncidentStatus;
  @IsString() @MaxLength(4000) body!: string;
}

class SubscribeDto {
  @IsEmail() email!: string;
}

class ConfirmDto {
  @IsString() token!: string;
}

@ApiTags('status')
@Controller('status')
export class PublicStatusController {
  constructor(private readonly incidents: IncidentsService) {}

  @Get('incidents')
  @ApiOperation({
    summary:
      'Public list of currently-open + recently-resolved incidents (90 days). Backs the hosted ' +
      'status page; safe to cache aggressively.',
  })
  list() {
    return this.incidents.listForStatusPage();
  }

  @Post('subscribe')
  @HttpCode(202)
  @ApiOperation({
    summary:
      'Subscribe an email address to incident notifications. Returns immediately with a ' +
      'pending status — confirmation is via a double-opt-in email.',
  })
  subscribe(@Body() dto: SubscribeDto) {
    return this.incidents.subscribe(dto.email);
  }

  @Post('confirm')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Confirm a pending email subscription via the token from the double-opt-in email.',
  })
  confirm(@Body() dto: ConfirmDto) {
    return this.incidents.confirm(dto.token);
  }

  @Post('unsubscribe')
  @HttpCode(200)
  @ApiOperation({ summary: 'Unsubscribe via the token from any email footer.' })
  unsubscribe(@Body() dto: ConfirmDto) {
    return this.incidents.unsubscribe(dto.token);
  }
}

@ApiTags('status')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('admin/status')
export class AdminStatusController {
  constructor(private readonly incidents: IncidentsService) {}

  @Get('incidents')
  @ApiOperation({ summary: 'Admin: every incident, latest first (limit 200).' })
  list() {
    return this.incidents.listAdmin();
  }

  @Get('incidents/:id')
  @ApiOperation({ summary: 'Fetch one incident with the full update timeline.' })
  get(@Param('id') id: string) {
    return this.incidents.get(id);
  }

  @Post('incidents')
  @Audit('status.create_incident', { resourceType: 'StatusIncident' })
  @ApiOperation({
    summary:
      'Declare a customer-facing incident. The initial update body is what subscribers see in ' +
      'the email; subsequent updates fan out via the same channel.',
  })
  create(@Req() req: Request, @Body() dto: CreateIncidentDto) {
    const user = req.user as { id: string };
    return this.incidents.createIncident({ ...dto, createdBy: user.id });
  }

  @Post('incidents/:id/updates')
  @Audit('status.update_incident', { resourceType: 'StatusIncident' })
  @ApiOperation({
    summary:
      'Append an update to an open incident. RESOLVED stamps `resolved_at` and stops further ' +
      'subscriber emails (except the post-mortem follow-up).',
  })
  update(
    @Req() req: Request,
    @Param('id') id: string,
    @Body() dto: UpdateIncidentDto,
  ) {
    const user = req.user as { id: string };
    return this.incidents.appendUpdate(id, { ...dto, createdBy: user.id });
  }

  @Get('subscribers')
  @ApiOperation({ summary: 'Admin: list subscribers (active + pending + unsubscribed).' })
  subscribers() {
    return this.incidents.listSubscribers();
  }
}
