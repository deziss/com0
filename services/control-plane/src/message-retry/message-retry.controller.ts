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
  IsNumber,
  IsOptional,
  IsString,
  Max,
  Min,
} from 'class-validator';
import {
  MessageRetryService,
  type DlqEntryStatus,
} from './message-retry.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreatePolicyDto {
  @IsOptional() @IsString() projectId?: string;
  @IsOptional() @IsString() channel?: string;
  @IsString() name!: string;
  @IsOptional() @IsInt() @Min(1) @Max(20) maxAttempts?: number;
  @IsOptional() @IsInt() @Min(0) initialDelayMs?: number;
  @IsOptional() @IsNumber() @Min(1) backoffMultiplier?: number;
  @IsOptional() @IsInt() @Min(0) maxDelayMs?: number;
  @IsOptional() @IsInt() @Min(0) @Max(100) jitterPct?: number;
  @IsOptional() @IsArray() retryableCodes?: string[];
  @IsOptional() @IsInt() @Min(60) dlqTtlSeconds?: number;
}

class EnterDlqDto {
  @IsString() messageId!: string;
  @IsString() channel!: string;
  @IsOptional() @IsString() provider?: string;
  @IsOptional() @IsString() lastErrorCode?: string;
  @IsOptional() @IsString() lastErrorMsg?: string;
  @IsOptional() @IsString() canonicalCode?: string;
  @IsInt() @Min(0) attempts!: number;
  @IsOptional() payloadSnapshot?: Record<string, unknown>;
  @IsOptional() @IsInt() dlqTtlSeconds?: number;
}

class LogAttemptDto {
  @IsString() messageId!: string;
  @IsInt() @Min(1) attemptNum!: number;
  @IsOptional() @IsString() provider?: string;
  @IsIn(['SUCCESS','FAILED','SKIPPED']) outcome!: 'SUCCESS' | 'FAILED' | 'SKIPPED';
  @IsOptional() @IsString() errorCode?: string;
  @IsOptional() @IsString() errorMessage?: string;
  @IsOptional() @IsInt() @Min(0) durationMs?: number;
}

class DisposeDlqDto {
  @IsString() resolvedBy!: string;
  @IsOptional() @IsString() note?: string;
}

// ---------- Tenant: policy management + DLQ UI ---------------------------

@ApiTags('message-retry')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/message-retry')
export class MessageRetryController {
  constructor(private readonly svc: MessageRetryService) {}

  @Get('policies')
  listPolicies(@Param('tenantId') tenantId: string, @Query('channel') channel?: string) {
    return this.svc.listPolicies(tenantId, channel);
  }

  @Post('policies')
  @Audit('message_retry.policy.create', { resourceType: 'MessageRetryPolicy' })
  createPolicy(@Param('tenantId') tenantId: string, @Body() dto: CreatePolicyDto) {
    return this.svc.createPolicy({ tenantId, ...dto });
  }

  @Delete('policies/:id')
  @HttpCode(204)
  @Audit('message_retry.policy.delete', { resourceType: 'MessageRetryPolicy' })
  async deletePolicy(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    await this.svc.deletePolicy(id, tenantId);
  }

  // ---------- DLQ ----------------------------------------------------------

  @Get('dlq')
  @ApiOperation({ summary: 'List DLQ entries. Filter by status and channel.' })
  listDlq(
    @Param('tenantId') tenantId: string,
    @Query('status') status?: DlqEntryStatus,
    @Query('channel') channel?: string,
    @Query('limit') limit?: string,
  ) {
    return this.svc.listDlq(tenantId, status, channel, limit ? parseInt(limit, 10) : 50);
  }

  @Get('dlq/:id')
  getDlqEntry(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.svc.getDlqEntry(id, tenantId);
  }

  @Post('dlq/:id/retry')
  @HttpCode(200)
  @Audit('message_retry.dlq.retry', { resourceType: 'MessageDlqEntry' })
  @ApiOperation({ summary: 'Re-enqueue the DLQ message payload for delivery.' })
  retry(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: DisposeDlqDto,
  ) {
    return this.svc.retryDlqEntry(id, tenantId, dto.resolvedBy);
  }

  @Post('dlq/:id/discard')
  @HttpCode(200)
  @Audit('message_retry.dlq.discard', { resourceType: 'MessageDlqEntry' })
  discard(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: DisposeDlqDto,
  ) {
    return this.svc.discardDlqEntry(id, tenantId, dto.resolvedBy, dto.note);
  }

  @Get('attempts/:messageId')
  listAttempts(@Param('messageId') messageId: string) {
    return this.svc.listAttempts(messageId);
  }
}

// ---------- Internal: dispatcher + sweep ---------------------------------

@ApiTags('message-retry')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('internal/message-retry')
export class MessageRetryInternalController {
  constructor(private readonly svc: MessageRetryService) {}

  @Post('next-delay')
  @HttpCode(200)
  @ApiOperation({ summary: 'Dispatcher: compute next retry delay for a given attempt number.' })
  computeNextDelay(
    @Query('tenantId') tenantId: string,
    @Query('channel') channel: string,
    @Body() body: { attemptNum: number },
  ) {
    return this.svc.computeNextDelay(tenantId, channel, body.attemptNum);
  }

  @Post('dlq')
  @HttpCode(200)
  @ApiOperation({ summary: 'Dispatcher: move an exhausted message into the DLQ.' })
  enterDlq(@Query('tenantId') tenantId: string, @Body() dto: EnterDlqDto) {
    return this.svc.enterDlq({ tenantId, ...dto });
  }

  @Post('attempts')
  @HttpCode(204)
  async logAttempt(@Body() dto: LogAttemptDto) {
    await this.svc.logAttempt(dto);
  }

  @Post('sweep-expired')
  @HttpCode(200)
  sweepExpired() {
    return this.svc.sweepExpiredDlq();
  }
}
