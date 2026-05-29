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
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Min,
} from 'class-validator';
import {
  ReplicationLagService,
  type StreamType,
} from './replication-lag.service.js';

class RegisterStreamDto {
  @IsString() id!: string;
  @IsString() sourceRegion!: string;
  @IsString() targetRegion!: string;
  @IsIn(['POSTGRES', 'CITUS', 'CLICKHOUSE', 'KAFKA', 'PULSAR', 'DEBEZIUM', 'S3'])
  streamType!: StreamType;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsNumber() @Min(0) warnLagSeconds?: number;
  @IsOptional() @IsNumber() @Min(0) pageLagSeconds?: number;
  @IsOptional() @IsInt() @Min(1) thresholdBreachSeconds?: number;
  @IsOptional() @IsString() alertTarget?: string;
}

class SampleDto {
  @IsString() streamId!: string;
  @IsNumber() lagSeconds!: number;
  @IsOptional() @IsObject() rawMetric?: Record<string, unknown>;
}

class ToggleDto {
  @IsBoolean() enabled!: boolean;
}

// Reporter intake (called by every region's reporter sidecars).
@ApiTags('replication-lag')
@Controller('replication-lag')
export class ReplicationLagSampleController {
  constructor(private readonly lag: ReplicationLagService) {}

  @Post('samples')
  @HttpCode(204)
  @ApiOperation({
    summary:
      'Reporter intake. Authenticated via REGION_HEARTBEAT_TOKEN (same as ' +
      '/region-health/heartbeat) since reporters share a sidecar process.',
  })
  recordSample(@Headers('authorization') auth: string | undefined, @Body() dto: SampleDto) {
    const expected = process.env.REGION_HEARTBEAT_TOKEN ?? 'dev-region-heartbeat-token';
    if (!auth || auth !== `Bearer ${expected}`) {
      throw new UnauthorizedException('invalid reporter token');
    }
    return this.lag.recordSample(dto);
  }
}

// Operator-facing management + read API.
@ApiTags('replication-lag')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('admin/replication-lag')
export class ReplicationLagAdminController {
  constructor(private readonly lag: ReplicationLagService) {}

  @Get('streams')
  listStreams() {
    return this.lag.listStreams();
  }

  @Post('streams')
  @ApiOperation({
    summary:
      'Register or update a replication stream. Idempotent — re-registering ' +
      'the same id updates its config (thresholds, alert target).',
  })
  register(@Body() dto: RegisterStreamDto) {
    return this.lag.registerStream(dto);
  }

  @Post('streams/:id/toggle')
  toggle(@Param('id') id: string, @Body() dto: ToggleDto) {
    return this.lag.setEnabled(id, dto.enabled);
  }

  @Get('statuses')
  @ApiOperation({
    summary:
      'Current rollup per stream. PAGE level means the failover ' +
      'orchestrator will refuse to cut over to that target region.',
  })
  statuses() {
    return this.lag.streamStatuses();
  }

  @Get('regions/:region/failover-ready')
  failoverReady(@Param('region') region: string) {
    return this.lag.regionFailoverReady(region);
  }
}
