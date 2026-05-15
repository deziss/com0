// Verify API endpoints. Mounted on the project URL so OTP / magic links
// inherit project-level rate limits and sender identities.

import { Body, Controller, Param, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { IsEmail, IsIn, IsInt, IsOptional, IsString, IsUrl, Max, Min, MinLength } from 'class-validator';
import { VerifyService } from './verify.service.js';

class StartOtpDto {
  @IsIn(['SMS', 'EMAIL', 'VOICE']) channel!: 'SMS' | 'EMAIL' | 'VOICE';
  @IsString() identifier!: string;
  @IsOptional() @IsInt() @Min(4) @Max(10) length?: number;
  @IsOptional() @IsInt() @Min(60) @Max(1800) ttlSeconds?: number;
  @IsOptional() @IsString() template?: string;
}

class StartMagicDto {
  @IsEmail() identifier!: string;
  @IsUrl({ require_tld: false }) redirectUrl!: string;
  @IsOptional() @IsInt() @Min(60) @Max(3600) ttlSeconds?: number;
}

class CheckDto {
  @IsString() identifier!: string;
  @IsString() @MinLength(4) code!: string;
}

class TotpEnrollDto {
  @IsString() userIdentifier!: string;
  @IsOptional() @IsString() label?: string;
}

class TotpConfirmDto {
  @IsString() userIdentifier!: string;
  @IsString() @MinLength(6) code!: string;
}

@ApiTags('verify')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/verify')
export class VerifyController {
  constructor(private readonly verify: VerifyService) {}

  @Post('otp/start')
  @ApiOperation({
    summary:
      'Start an OTP flow on SMS / EMAIL / VOICE. Returns the verification id and an opaque ' +
      'message preview so the dispatcher can render + deliver the code. The code itself is ' +
      'never returned in production responses.',
  })
  startOtp(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: StartOtpDto,
  ) {
    return this.verify.startOtp({ tenantId, projectId, ...dto });
  }

  @Post('otp/check')
  @ApiOperation({ summary: 'Check an OTP code against the most recent pending verification.' })
  checkOtp(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: CheckDto,
  ) {
    return this.verify.check({ tenantId, projectId, ...dto });
  }

  @Post('magic-link/start')
  @ApiOperation({
    summary:
      'Send a magic-link email. The recipient clicks the link → we redirect to your ' +
      'redirectUrl with `?id=...&token=...`. POST `/magic-link/check` to consume it.',
  })
  startMagic(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: StartMagicDto,
  ) {
    return this.verify.startMagicLink({ tenantId, projectId, ...dto });
  }

  @Post('magic-link/check')
  @ApiOperation({ summary: 'Consume a magic-link token. Token is one-shot.' })
  checkMagic(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: CheckDto,
  ) {
    return this.verify.check({ tenantId, projectId, ...dto });
  }

  @Post('totp/enroll')
  @ApiOperation({
    summary:
      'Enroll a user in TOTP. Returns an `otpauth://` URI (encode as QR for the user) and the ' +
      'base32 secret (display once). Calls to `/totp/confirm` lock the enrollment.',
  })
  enrollTotp(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: TotpEnrollDto,
  ) {
    return this.verify.enrollTotp({ tenantId, projectId, ...dto });
  }

  @Post('totp/confirm')
  @ApiOperation({ summary: 'Confirm enrollment by verifying the first TOTP code.' })
  confirmTotp(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: TotpConfirmDto,
  ) {
    return this.verify.confirmTotp({ tenantId, projectId, ...dto });
  }

  @Post('totp/verify')
  @ApiOperation({ summary: 'Verify a TOTP code at sign-in. ±30s clock drift tolerated.' })
  async verifyTotp(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: TotpConfirmDto,
  ) {
    const ok = await this.verify.verifyTotp({ tenantId, projectId, ...dto });
    return { status: ok ? 'VERIFIED' : 'FAILED' };
  }
}
