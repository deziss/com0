import {
  Body,
  Controller,
  Get,
  Headers,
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
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  Min,
} from 'class-validator';
import {
  BotVerificationService,
  type Provider,
} from './bot-verification.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class IssueDto {
  @IsUUID() projectId!: string;
  @IsOptional() @IsString() ipAddress?: string;
  @IsOptional() @IsString() userAgent?: string;
  @IsOptional() @IsString() referrer?: string;
  @IsOptional() @IsString() acceptLanguage?: string;
  @IsOptional() @IsObject() signals?: Record<string, unknown>;
}

class ClearDto {
  @IsString() providerToken!: string;
  @IsBoolean() providerVerified!: boolean;
}

class VerifyDto {
  @IsString() token!: string;
}

class UpdateConfigDto {
  @IsOptional() @IsIn(['TURNSTILE', 'HCAPTCHA', 'RECAPTCHA_V3', 'RECAPTCHA_V2', 'PROOF_OF_WORK'])
  provider?: Provider;
  @IsOptional() @IsUUID() secretRefId?: string;
  @IsOptional() @IsInt() @Min(0) @Max(100) escalateInvisibleAtScore?: number;
  @IsOptional() @IsInt() @Min(0) @Max(100) escalateInteractiveAtScore?: number;
  @IsOptional() @IsArray() trustedCidrs?: string[];
}

@ApiTags('bot-verification')
@Controller('tenants/:tenantId/bot-verification')
export class BotVerificationPublicController {
  constructor(private readonly bot: BotVerificationService) {}

  @Post('issue')
  @ApiOperation({
    summary:
      'Issue a challenge. Low-score requests return a one-shot token ' +
      'immediately (kind=HEURISTIC, state=PASSED). Mid/high return a ' +
      'PENDING challenge plus the client spec — the front-end clears it ' +
      'via the provider and posts back to /clear.',
  })
  issue(
    @Param('tenantId') tenantId: string,
    @Body() dto: IssueDto,
    @Headers('x-forwarded-for') forwardedFor?: string,
    @Headers('user-agent') ua?: string,
    @Headers('referer') referer?: string,
    @Headers('accept-language') acceptLanguage?: string,
  ) {
    return this.bot.issue({
      tenantId,
      projectId: dto.projectId,
      ipAddress: dto.ipAddress ?? forwardedFor?.split(',')[0]?.trim(),
      userAgent: dto.userAgent ?? ua,
      referrer: dto.referrer ?? referer,
      acceptLanguage: dto.acceptLanguage ?? acceptLanguage,
      signals: dto.signals,
    });
  }

  @Post('challenges/:id/clear')
  clear(@Param('id') id: string, @Body() dto: ClearDto) {
    return this.bot.clear({ challengeId: id, ...dto });
  }

  @Post('verify')
  @ApiOperation({
    summary:
      'Gated handler consumes a previously-passed token. One-shot: the ' +
      'token is invalidated atomically so replay attempts fail.',
  })
  verify(@Body() dto: VerifyDto) {
    return this.bot.verify({ token: dto.token });
  }
}

@ApiTags('bot-verification')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/bot-verification/admin')
export class BotVerificationAdminController {
  constructor(private readonly bot: BotVerificationService) {}

  @Get('config')
  getConfig(@Param('tenantId') tenantId: string) {
    return this.bot.getConfig(tenantId);
  }

  @Post('config')
  @Audit('bot_verification.config.update', { resourceType: 'BotVerificationConfig' })
  updateConfig(@Param('tenantId') tenantId: string, @Body() dto: UpdateConfigDto) {
    return this.bot.updateConfig({ tenantId, ...dto });
  }

  @Get('challenges')
  recent(@Param('tenantId') tenantId: string, @Query('limit') limit?: string) {
    return this.bot.recent({ tenantId, limit: limit ? Number(limit) : undefined });
  }

  @Get('stats')
  stats(@Param('tenantId') tenantId: string) {
    return this.bot.stats(tenantId);
  }
}
