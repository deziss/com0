import {
  Body,
  Controller,
  Get,
  Headers,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  Min,
} from 'class-validator';
import type { Request } from 'express';
import {
  StepUpAuthService,
  type StepUpFactor,
} from './step-up-auth.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class BeginChallengeDto {
  @IsString() action!: string;
  @IsOptional() @IsString() resourceType?: string;
  @IsOptional() @IsString() resourceId?: string;
  @IsOptional() @IsArray() acceptedFactors?: StepUpFactor[];
  @IsOptional() @IsInt() @Min(30) @Max(1800) ttlSeconds?: number;
}

class ClearChallengeDto {
  @IsIn(['WEBAUTHN', 'TOTP', 'EMAIL_LINK', 'SMS_OTP']) factor!: StepUpFactor;
}

@ApiTags('step-up-auth')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/step-up')
export class StepUpAuthController {
  constructor(private readonly stepUp: StepUpAuthService) {}

  @Post('challenges')
  @Audit('step_up.challenge.begin', { resourceType: 'StepUpChallenge' })
  @ApiOperation({
    summary:
      'Begin a step-up challenge for a sensitive operation. Returns a ' +
      'challenge id; the client clears it via the factor-specific endpoint ' +
      'then attaches the resulting token on the protected call.',
  })
  begin(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Body() dto: BeginChallengeDto,
    @Headers('x-forwarded-for') forwardedFor?: string,
    @Headers('user-agent') userAgent?: string,
  ) {
    const user = req.user as { id: string };
    return this.stepUp.begin({
      tenantId,
      userId: user.id,
      action: dto.action,
      resourceType: dto.resourceType,
      resourceId: dto.resourceId,
      acceptedFactors: dto.acceptedFactors,
      ttlSeconds: dto.ttlSeconds,
      ip: forwardedFor?.split(',')[0]?.trim(),
      userAgent,
    });
  }

  @Post('challenges/:id/clear')
  @Audit('step_up.challenge.clear', { resourceType: 'StepUpChallenge' })
  clear(
    @Req() req: Request,
    @Param('id') challengeId: string,
    @Body() dto: ClearChallengeDto,
  ) {
    const user = req.user as { id: string };
    return this.stepUp.clear({ challengeId, factor: dto.factor, userId: user.id });
  }

  @Get('challenges/:id')
  get(@Param('id') id: string) {
    return this.stepUp.getChallenge(id);
  }
}
