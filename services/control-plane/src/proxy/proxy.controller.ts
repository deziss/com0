// Number Masking / Proxy session endpoints.

import { Body, Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ProxyService } from './proxy.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class PartyDto {
  @IsString() @MaxLength(120) id!: string;
  @IsString() @Matches(/^\+\d{8,15}$/) number!: string;
}

class CreateSessionDto {
  @ValidateNested() @Type(() => PartyDto) partyA!: PartyDto;
  @ValidateNested() @Type(() => PartyDto) partyB!: PartyDto;
  @IsOptional() @IsString() @MaxLength(120) label?: string;
  @IsOptional() @IsInt() @Min(60) @Max(60 * 60 * 24 * 30) ttlSeconds?: number;
  @IsOptional() @IsBoolean() recordAudio?: boolean;
}

class ExtendDto {
  @IsInt() @Min(60) @Max(60 * 60 * 24 * 30) extraSeconds!: number;
}

@ApiTags('proxy')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/proxy/sessions')
export class ProxyController {
  constructor(private readonly proxy: ProxyService) {}

  @Post()
  @Audit('proxy.create_session', { resourceType: 'ProxySession' })
  @ApiOperation({
    summary:
      'Create a masked-number session — both parties exchange messages and calls through ' +
      'a platform-owned proxy number, never seeing each other\'s real number. Returns the ' +
      'proxy number to print in the UI.',
  })
  create(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: CreateSessionDto,
  ) {
    return this.proxy.createSession({ tenantId, projectId, ...dto });
  }

  @Get()
  @ApiOperation({ summary: 'List proxy sessions in this project — most recent first.' })
  list(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Query('status') status?: 'ACTIVE' | 'EXPIRED' | 'TERMINATED',
    @Query('limit') limit?: string,
  ) {
    return this.proxy.list(tenantId, projectId, {
      status,
      limit: limit ? Number(limit) : undefined,
    });
  }

  @Get(':id')
  @ApiOperation({ summary: 'Fetch a single proxy session.' })
  get(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.proxy.get(tenantId, id);
  }

  @Get(':id/events')
  @ApiOperation({ summary: 'Append-only event log for the session — every routed SMS or call.' })
  events(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Query('limit') limit?: string,
  ) {
    return this.proxy.listEvents(tenantId, id, limit ? Number(limit) : 200);
  }

  @Post(':id/extend')
  @Audit('proxy.extend_session', { resourceType: 'ProxySession' })
  @ApiOperation({ summary: 'Push the session expiry forward by `extraSeconds`.' })
  extend(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: ExtendDto,
  ) {
    return this.proxy.extend(tenantId, id, dto.extraSeconds);
  }

  @Post(':id/terminate')
  @Audit('proxy.terminate_session', { resourceType: 'ProxySession' })
  @ApiOperation({ summary: 'End the session immediately. Inbound after this returns no-route.' })
  terminate(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.proxy.terminate(tenantId, id);
  }
}
