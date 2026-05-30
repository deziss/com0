import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Req,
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
  IsUUID,
  Min,
} from 'class-validator';
import type { Request } from 'express';
import {
  WarmupRampService,
  type RampKind,
  type RampState,
  type ScheduleStep,
} from './warmup-ramp.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreateRampDto {
  @IsUUID() projectId!: string;
  @IsUUID() senderId!: string;
  @IsIn(['EMAIL_IP', 'EMAIL_DOMAIN', 'SMS_SHORTCODE', 'WHATSAPP_TIER']) kind!: RampKind;
  @IsOptional() @IsArray() schedule?: ScheduleStep[];
  @IsOptional() @IsInt() @Min(1) stableDaysRequired?: number;
}

class StateDto {
  @IsIn(['SCHEDULED', 'ACTIVE', 'PAUSED', 'COMPLETED', 'FAILED']) state!: RampState;
  @IsOptional() @IsString() reason?: string;
}

class RecordAttemptDto {
  @IsUUID() rampId!: string;
  @IsBoolean() delivered!: boolean;
  @IsOptional() @IsBoolean() bounced?: boolean;
  @IsOptional() @IsBoolean() spamReport?: boolean;
}

@ApiTags('warmup-ramp')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/warmup-ramps')
export class WarmupRampController {
  constructor(private readonly ramps: WarmupRampService) {}

  @Get()
  list(@Param('tenantId') tenantId: string) {
    return this.ramps.list(tenantId);
  }

  @Post()
  @Audit('warmup_ramp.create', { resourceType: 'WarmupRamp' })
  @ApiOperation({
    summary:
      'Create a warmup ramp with a daily schedule. Defaults to industry-' +
      'standard curves (Mailgun-style for email IP, Meta tiers for WhatsApp). ' +
      'Pass `schedule` to override.',
  })
  create(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Body() dto: CreateRampDto,
  ) {
    const user = req.user as { id: string };
    return this.ramps.create({ tenantId, ...dto, createdBy: user.id });
  }

  @Get(':id')
  get(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.ramps.get({ tenantId, id });
  }

  @Post(':id/state')
  @Audit('warmup_ramp.state', { resourceType: 'WarmupRamp' })
  setState(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: StateDto,
  ) {
    return this.ramps.setState({ tenantId, id, ...dto });
  }

  @Get(':id/history')
  history(@Param('id') id: string) {
    return this.ramps.dailyHistory(id);
  }

  @Get('senders/:senderId/quota')
  @ApiOperation({
    summary:
      'Dispatcher hot path. Returns today\'s budget + remaining for the ' +
      'sender\'s active ramp. Senders with no ramp return MAX_SAFE_INTEGER ' +
      '(i.e. no constraint from this module — other rate-limit modules apply).',
  })
  quota(@Param('senderId') senderId: string) {
    return this.ramps.quotaForToday(senderId);
  }

  @Post('attempts')
  recordAttempt(@Body() dto: RecordAttemptDto) {
    return this.ramps.recordAttempt(dto);
  }
}
