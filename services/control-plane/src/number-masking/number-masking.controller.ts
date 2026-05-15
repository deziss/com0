import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Min,
} from 'class-validator';
import {
  NumberMaskingService,
  type SessionStatus,
  type NumberStatus,
  type EventKind,
  type EventDirection,
  type EventOutcome,
} from './number-masking.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class AddPoolNumberDto {
  @Matches(/^\+[1-9]\d{6,14}$/) phoneNumber!: string;
  @IsString() countryCode!: string;
  @IsOptional() @IsArray() capabilities?: string[];
}

class CreateSessionDto {
  @IsString() projectId!: string;
  @IsString() partyARef!: string;
  @Matches(/^\+[1-9]\d{6,14}$/) partyANumber!: string;
  @IsString() partyBRef!: string;
  @Matches(/^\+[1-9]\d{6,14}$/) partyBNumber!: string;
  @IsOptional() @IsString() countryCode?: string;
  @IsOptional() @IsArray() capabilities?: string[];
  @IsOptional() @IsBoolean() recordCalls?: boolean;
  @IsString() expiresAt!: string;
}

class TerminateDto {
  @IsString() reason!: string;
}

class LookupBridgeDto {
  @IsString() proxyNumber!: string;
  @IsString() callingParty!: string;
}

class RecordEventDto {
  @IsIn(['SMS', 'VOICE', 'MMS', 'BLOCKED']) eventKind!: EventKind;
  @IsIn(['A_TO_B', 'B_TO_A', 'OUTSIDER']) direction!: EventDirection;
  @IsOptional() @IsString() fromNumber?: string;
  @IsOptional() @IsString() toNumber?: string;
  @IsOptional() @IsInt() @Min(0) durationSec?: number;
  @IsOptional() @IsString() bodyEnc?: string;
  @IsOptional() @IsString() recordingKey?: string;
  @IsIn(['BRIDGED', 'REJECTED', 'FAILED']) outcome!: EventOutcome;
}

// ---------- Admin: pool management --------------------------------------

@ApiTags('number-masking')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('admin/number-masking/pool')
export class NumberMaskingPoolController {
  constructor(private readonly masking: NumberMaskingService) {}

  @Get()
  list(
    @Query('countryCode') countryCode?: string,
    @Query('status') status?: NumberStatus,
  ) {
    return this.masking.listPool({ countryCode, status });
  }

  @Post()
  @Audit('proxy_pool.add', { resourceType: 'ProxyPoolNumber' })
  add(@Body() dto: AddPoolNumberDto) {
    return this.masking.addNumber(dto);
  }

  @Delete(':id')
  @HttpCode(204)
  @Audit('proxy_pool.retire', { resourceType: 'ProxyPoolNumber' })
  async retire(@Param('id') id: string) {
    await this.masking.retireNumber(id);
  }

  @Post('sweep-cooldown')
  @HttpCode(200)
  @ApiOperation({ summary: 'Cron-callable: release COOLDOWN numbers older than window.' })
  sweepCooldown() {
    return this.masking.sweepCooldown();
  }
}

// ---------- Tenant: session management ----------------------------------

@ApiTags('number-masking')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/proxy-sessions')
export class NumberMaskingSessionsController {
  constructor(private readonly masking: NumberMaskingService) {}

  @Get()
  list(
    @Param('tenantId') tenantId: string,
    @Query('projectId') projectId: string,
    @Query('status') status?: SessionStatus,
  ) {
    return this.masking.listSessions(tenantId, projectId, { status });
  }

  @Get(':id')
  get(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.masking.getSession(tenantId, id);
  }

  @Post()
  @Audit('proxy_session.create', { resourceType: 'ProxySession' })
  @ApiOperation({
    summary:
      'Allocate a proxy number for a two-party masked conversation. Leases ' +
      'a number that hasn\'t been used between this pair within cooldown.',
  })
  create(@Param('tenantId') tenantId: string, @Body() dto: CreateSessionDto) {
    return this.masking.createSession({ tenantId, ...dto });
  }

  @Post(':id/terminate')
  @Audit('proxy_session.terminate', { resourceType: 'ProxySession' })
  terminate(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: TerminateDto,
  ) {
    return this.masking.terminate(tenantId, id, dto.reason);
  }

  @Get(':id/events')
  listEvents(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.masking.listEvents(tenantId, id);
  }
}

// ---------- Internal: dispatcher bridge + sweep -------------------------

@ApiTags('number-masking')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('internal/number-masking')
export class NumberMaskingInternalController {
  constructor(private readonly masking: NumberMaskingService) {}

  @Post('lookup-bridge')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Voice/SMS dispatcher RPC. Resolves an inbound (proxy, caller) to ' +
      'the target party or refuses if the caller is not a participant.',
  })
  lookupBridge(@Body() dto: LookupBridgeDto) {
    return this.masking.lookupBridge(dto);
  }

  @Post('sessions/:sessionId/events')
  @HttpCode(204)
  async recordEvent(
    @Param('sessionId') sessionId: string,
    @Body() dto: RecordEventDto,
  ) {
    await this.masking.recordEvent({ sessionId, ...dto });
  }

  @Post('sweep-expired')
  @HttpCode(200)
  sweepExpired() {
    return this.masking.sweepExpired();
  }
}
