import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { IsEmail, IsOptional, IsString } from 'class-validator';
import type { Request } from 'express';
import { OnboardingSequenceService } from './onboarding-sequence.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class EnrollDto {
  @IsEmail() recipientEmail!: string;
  @IsOptional() @IsString() recipientName?: string;
}

class UnenrollDto {
  @IsString() reason!: string;
}

@ApiTags('onboarding-sequence')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/onboarding-sequence')
export class OnboardingSequenceController {
  constructor(private readonly seq: OnboardingSequenceService) {}

  @Get('status')
  @ApiOperation({
    summary:
      'Show drip-sequence enrollment state + which steps have been sent. ' +
      'Distinct from the in-app onboarding checklist — this tracks the ' +
      'outbound email drip to the admin\'s inbox.',
  })
  status(@Param('tenantId') tenantId: string) {
    return this.seq.status(tenantId);
  }

  @Post('enroll')
  @HttpCode(204)
  @Audit('onboarding_sequence.enroll', { resourceType: 'OnboardingEnrollment' })
  @ApiOperation({
    summary:
      'Enroll (or re-enroll) the tenant in the drip sequence. Called ' +
      'automatically on signup; re-enrolling an already-active tenant is a no-op.',
  })
  enroll(@Param('tenantId') tenantId: string, @Body() dto: EnrollDto) {
    return this.seq.enroll({
      tenantId,
      recipientEmail: dto.recipientEmail,
      recipientName: dto.recipientName,
    });
  }

  @Post('unenroll')
  @HttpCode(204)
  @Audit('onboarding_sequence.unenroll', { resourceType: 'OnboardingEnrollment' })
  @ApiOperation({
    summary:
      'Stop the drip — used when a tenant upgrades to a paid plan or ' +
      'explicitly unsubscribes via the list-unsubscribe header.',
  })
  unenroll(
    @Req() _req: Request,
    @Param('tenantId') tenantId: string,
    @Body() dto: UnenrollDto,
  ) {
    return this.seq.unenroll({ tenantId, reason: dto.reason });
  }
}
