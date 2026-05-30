import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { IsBoolean, IsOptional, IsString } from 'class-validator';
import type { Request } from 'express';
import { TwoFactorService } from './two-factor.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class StartTotpDto {
  @IsString() label!: string;
  @IsOptional() @IsString() issuer?: string;
}

class ActivateTotpDto {
  @IsBoolean() verifiedNow!: boolean;
}

class ConsumeRecoveryDto {
  @IsString() code!: string;
}

class RevokeDto {
  @IsString() reason!: string;
}

@ApiTags('two-factor')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/two-factor')
export class TwoFactorController {
  constructor(private readonly mfa: TwoFactorService) {}

  @Get()
  list(@Req() req: Request, @Param('tenantId') tenantId: string) {
    const user = req.user as { id: string };
    return this.mfa.list({ tenantId, userId: user.id });
  }

  @Post('totp/start')
  @Audit('two_factor.totp.start', { resourceType: 'TwoFactorEnrollment' })
  @ApiOperation({
    summary:
      'Start TOTP enrollment. Returns the secret + otpauth URL ONCE — ' +
      'the user scans into their authenticator, then calls /activate with ' +
      'a verified code.',
  })
  startTotp(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Body() dto: StartTotpDto,
  ) {
    const user = req.user as { id: string };
    return this.mfa.startTotpEnrollment({
      tenantId,
      userId: user.id,
      label: dto.label,
      issuer: dto.issuer,
    });
  }

  @Post('totp/:enrollmentId/activate')
  @Audit('two_factor.totp.activate', { resourceType: 'TwoFactorEnrollment' })
  activateTotp(
    @Param('tenantId') tenantId: string,
    @Param('enrollmentId') enrollmentId: string,
    @Body() dto: ActivateTotpDto,
  ) {
    return this.mfa.activateTotp({
      tenantId,
      enrollmentId,
      verifiedNow: dto.verifiedNow,
    });
  }

  @Post('recovery-codes/issue')
  @Audit('two_factor.recovery_codes.issue', { resourceType: 'TwoFactorEnrollment' })
  @ApiOperation({
    summary:
      'Issue a fresh set of 10 recovery codes. Replaces any prior set. ' +
      'Codes returned ONCE — store them somewhere the user can find them ' +
      'when they lose their TOTP.',
  })
  issueRecoveryCodes(@Req() req: Request, @Param('tenantId') tenantId: string) {
    const user = req.user as { id: string };
    return this.mfa.issueRecoveryCodes({ tenantId, userId: user.id });
  }

  @Post('recovery-codes/consume')
  @Audit('two_factor.recovery_codes.consume', { resourceType: 'TwoFactorEnrollment' })
  consumeRecoveryCode(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Body() dto: ConsumeRecoveryDto,
  ) {
    const user = req.user as { id: string };
    return this.mfa.consumeRecoveryCode({ tenantId, userId: user.id, code: dto.code });
  }

  @Delete(':id')
  @Audit('two_factor.revoke', { resourceType: 'TwoFactorEnrollment' })
  revoke(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: RevokeDto,
  ) {
    return this.mfa.revoke({ tenantId, enrollmentId: id, reason: dto.reason });
  }
}
