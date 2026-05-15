import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  IsArray,
  IsBoolean,
  IsIn,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import type { Request } from 'express';
import {
  CarrierOutagesService,
  type OutageKind,
  type OutageStatus,
  type Severity,
  type UpdateKind,
} from './carrier-outages.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreateOutageDto {
  @IsIn(['PROVIDER', 'CARRIER']) kind!: OutageKind;
  @IsString() target!: string;
  @IsString() @MaxLength(120) displayLabel!: string;
  @IsOptional() @IsIn(['INVESTIGATING', 'IDENTIFIED', 'MONITORING', 'RESOLVED']) status?: OutageStatus;
  @IsOptional() @IsIn(['OPERATIONAL', 'DEGRADED', 'PARTIAL_OUTAGE', 'MAJOR_OUTAGE']) severity?: Severity;
  @IsOptional() @IsArray() affectedChannels?: string[];
  @IsOptional() @IsArray() affectedCountries?: string[];
  @IsString() summary!: string;
  @IsOptional() @IsString() source?: string;
  @IsOptional() @IsString() externalRef?: string;
  @IsOptional() @IsBoolean() publicVisible?: boolean;
  @IsOptional() @IsObject() metadata?: Record<string, unknown>;
}

class UpdateOutageDto {
  @IsOptional() @IsIn(['INVESTIGATING', 'IDENTIFIED', 'MONITORING', 'RESOLVED']) status?: OutageStatus;
  @IsOptional() @IsIn(['OPERATIONAL', 'DEGRADED', 'PARTIAL_OUTAGE', 'MAJOR_OUTAGE']) severity?: Severity;
  @IsOptional() @IsArray() affectedChannels?: string[];
  @IsOptional() @IsArray() affectedCountries?: string[];
  @IsOptional() @IsString() summary?: string;
  @IsOptional() @IsBoolean() publicVisible?: boolean;
  @IsOptional() @IsString() displayLabel?: string;
}

class PostUpdateDto {
  @IsIn(['INVESTIGATING', 'IDENTIFIED', 'MONITORING', 'RESOLVED', 'COMMENT']) updateKind!: UpdateKind;
  @IsString() body!: string;
}

class ResolveDto {
  @IsString() finalNote!: string;
}

// ---------- Admin (operator-only) ---------------------------------------

@ApiTags('carrier-outages')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('admin/carrier-outages')
export class CarrierOutagesAdminController {
  constructor(private readonly outages: CarrierOutagesService) {}

  @Get()
  list(
    @Query('kind') kind?: OutageKind,
    @Query('status') status?: OutageStatus,
    @Query('target') target?: string,
    @Query('includeResolved') includeResolved?: string,
  ) {
    return this.outages.list({
      kind, status, target,
      includeResolved: includeResolved === 'true',
    });
  }

  @Get(':id')
  get(@Param('id') id: string) {
    return this.outages.get(id);
  }

  @Get(':id/updates')
  listUpdates(@Param('id') id: string) {
    return this.outages.listUpdates(id);
  }

  @Post()
  @Audit('carrier_outage.create', { resourceType: 'CarrierOutage' })
  create(@Body() dto: CreateOutageDto, @Req() req: Request) {
    return this.outages.create({
      ...dto,
      createdBy: (req.user as any)?.id ?? null,
    });
  }

  @Patch(':id')
  @Audit('carrier_outage.update', { resourceType: 'CarrierOutage' })
  update(@Param('id') id: string, @Body() dto: UpdateOutageDto) {
    return this.outages.update(id, dto);
  }

  @Post(':id/updates')
  @Audit('carrier_outage.post_update', { resourceType: 'CarrierOutage' })
  @ApiOperation({
    summary:
      'Post a new update on the timeline. INVESTIGATING/IDENTIFIED/MONITORING/' +
      'RESOLVED kinds also transition the outage status.',
  })
  postUpdate(
    @Param('id') id: string,
    @Body() dto: PostUpdateDto,
    @Req() req: Request,
  ) {
    return this.outages.postUpdate(id, {
      ...dto,
      postedBy: (req.user as any)?.id,
    });
  }

  @Post(':id/resolve')
  @Audit('carrier_outage.resolve', { resourceType: 'CarrierOutage' })
  resolve(@Param('id') id: string, @Body() dto: ResolveDto, @Req() req: Request) {
    return this.outages.resolve(id, dto.finalNote, (req.user as any)?.id);
  }
}

// ---------- Public status page (no auth) --------------------------------

@ApiTags('carrier-outages')
@Controller('public/status/carrier-outages')
export class CarrierOutagesPublicController {
  constructor(private readonly outages: CarrierOutagesService) {}

  @Get()
  @ApiOperation({ summary: 'Currently-active customer-visible outages.' })
  active() {
    return this.outages.listActivePublic();
  }

  @Get('history')
  @ApiOperation({ summary: 'Resolved outages within the past N days (default 30).' })
  history(@Query('days') days?: string) {
    return this.outages.listPublicHistory(days ? Number(days) : 30);
  }
}

// ---------- Dispatcher hot-path lookup ----------------------------------

@ApiTags('carrier-outages')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('internal/carrier-outages')
export class CarrierOutagesInternalController {
  constructor(private readonly outages: CarrierOutagesService) {}

  @Get('active-for-route')
  @ApiOperation({
    summary:
      'Dispatcher entry: returns the most severe matching active outage ' +
      'for a (provider, carrier, channel, country) tuple, or null.',
  })
  getActiveForRoute(
    @Query('provider') provider?: string,
    @Query('carrier') carrier?: string,
    @Query('channel') channel?: string,
    @Query('country') country?: string,
  ) {
    if (!channel) return { error: 'channel is required' };
    return this.outages.getActiveForRoute({ provider, carrier, channel, country });
  }
}
