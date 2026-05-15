// Multi-step verification endpoints. Mounted under the project path
// alongside the single-factor /verify endpoints so they share a
// rate-limit bucket.

import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUrl,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { StepUpService } from './step-up.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreateDto {
  @IsString() @MinLength(3) @MaxLength(120) purpose!: string;
  @IsString() @MaxLength(160) subjectId!: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(6) @IsString({ each: true })
  factorsRequired!: string[];
  @IsOptional() @IsInt() @Min(60) @Max(60 * 60) ttlSeconds?: number;
  @IsOptional() @IsUrl({ require_tld: false }) callbackUrl?: string;
  @IsOptional() @IsObject() metadata?: Record<string, unknown>;
}

class VerifyFactorDto {
  @IsString() factor!: string;
  @IsString() @MinLength(4) code!: string;
}

class RejectDto {
  @IsOptional() @IsString() @MaxLength(500) reason?: string;
}

@ApiTags('verify')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/verify/step-up')
export class StepUpController {
  constructor(private readonly stepUp: StepUpService) {}

  @Post()
  @Audit('verify.step_up_create', { resourceType: 'StepUpFlow' })
  @ApiOperation({
    summary:
      'Create a step-up flow requiring N factors. Caller separately triggers each factor ' +
      '(via the existing /verify endpoints) and submits the codes back to /verify-factor. ' +
      'Flow flips APPROVED only when every required factor is verified.',
  })
  create(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: CreateDto,
  ) {
    return this.stepUp.create({ tenantId, projectId, ...dto });
  }

  @Get(':flowId')
  @ApiOperation({ summary: 'Get current state of a step-up flow.' })
  get(@Param('tenantId') tenantId: string, @Param('flowId') flowId: string) {
    return this.stepUp.get(tenantId, flowId);
  }

  @Post(':flowId/verify-factor')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Submit a factor + code. Flow auto-promotes to APPROVED when the last required factor ' +
      'verifies. Bad codes are tracked but don\'t auto-reject the flow — caller decides when ' +
      'to give up via /reject.',
  })
  verifyFactor(
    @Param('tenantId') tenantId: string,
    @Param('flowId') flowId: string,
    @Body() dto: VerifyFactorDto,
  ) {
    return this.stepUp.verifyFactor({ tenantId, flowId, ...dto });
  }

  @Post(':flowId/reject')
  @HttpCode(200)
  @Audit('verify.step_up_reject', { resourceType: 'StepUpFlow' })
  reject(
    @Param('tenantId') tenantId: string,
    @Param('flowId') flowId: string,
    @Body() dto: RejectDto,
  ) {
    return this.stepUp.reject(tenantId, flowId, dto.reason);
  }
}
