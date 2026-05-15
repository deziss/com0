import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  Post,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { IsIn, IsNumber, IsObject, IsOptional, IsString } from 'class-validator';
import { RegionHealthService, type RegionStatus } from './region-health.service.js';

class HeartbeatDto {
  @IsString() region!: string;
  @IsString() service!: string;
  @IsIn(['OK', 'DEGRADED', 'DOWN']) status!: RegionStatus;
  @IsOptional() @IsNumber() latencyP95Ms?: number;
  @IsOptional() @IsNumber() errorRateBps?: number;
  @IsOptional() @IsNumber() inflightCount?: number;
  @IsOptional() @IsObject() metadata?: Record<string, unknown>;
}

// The heartbeat endpoint is called by every service in every region every
// 30 seconds. JWT auth would be way too expensive at that fan-out and the
// services don't have a user context anyway — we use a shared bearer
// token from REGION_HEARTBEAT_TOKEN that all reporters know.
@ApiTags('region-health')
@Controller('region-health')
export class RegionHealthController {
  constructor(private readonly health: RegionHealthService) {}

  @Post('heartbeat')
  @HttpCode(204)
  @ApiOperation({
    summary:
      'Internal-only endpoint each service heartbeats into. Authenticated via ' +
      'a shared bearer token (REGION_HEARTBEAT_TOKEN); not exposed to tenants.',
  })
  heartbeat(@Headers('authorization') auth: string | undefined, @Body() dto: HeartbeatDto) {
    const expected = process.env.REGION_HEARTBEAT_TOKEN ?? 'dev-region-heartbeat-token';
    if (!auth || auth !== `Bearer ${expected}`) {
      throw new UnauthorizedException('invalid heartbeat token');
    }
    return this.health.heartbeat(dto);
  }
}

@ApiTags('region-health')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('region-health')
export class RegionHealthAdminController {
  constructor(private readonly health: RegionHealthService) {}

  @Get()
  @ApiOperation({
    summary:
      'List per-region health rollups. Logged-in operators consume this from ' +
      'the dashboard\'s status sidebar; the public status page polls a cached ' +
      'copy via the trust-portal route.',
  })
  list() {
    return this.health.listRegions();
  }

  @Get('overall')
  overall() {
    return this.health.overallStatus();
  }

  @Get(':region')
  region(@Param('region') region: string) {
    return this.health.getRegion(region);
  }
}
