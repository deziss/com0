import {
  Controller, Get, Post, Patch, Body, Param, Query,
  UseGuards, HttpCode, HttpStatus,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { IsString, IsOptional, IsIn, IsDateString } from 'class-validator';
import { StirShakenService } from './stir-shaken.service.js';

class RequestCertificateDto {
  @IsString() numberId!: string;
  @IsIn(['A', 'B', 'C']) attestationLevel!: 'A' | 'B' | 'C';
  @IsOptional() @IsIn(['TRANSNEXUS', 'NEUSTAR', 'ICONECTIV', 'INTERNAL']) provider?: string;
  @IsOptional() @IsString() originationId?: string;
}

class ActivateCertificateDto {
  @IsString() certUrl!: string;
  @IsString() certFingerprint!: string;
  @IsDateString() expiresAt!: string;
}

class RegisterCnamDto {
  @IsString() numberId!: string;
  @IsString() displayName!: string;
  @IsOptional() @IsIn(['TRANSNEXUS', 'BANDWIDTH', 'NEUSTAR']) provider?: string;
}

class UpdateCnamStatusDto {
  @IsIn(['PENDING', 'ACTIVE', 'REJECTED', 'CANCELLED']) status!: string;
  @IsOptional() @IsString() reason?: string;
}

class RegisterRobocallDto {
  @IsString() companyName!: string;
  @IsOptional() @IsString() fccFilerId?: string;
  @IsString() mitigationProgram!: string;
  @IsString() certificationText!: string;
}

@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/stir-shaken')
export class StirShakenController {
  constructor(private readonly svc: StirShakenService) {}

  @Get('certificates')
  list(
    @Param('tenantId') tenantId: string,
    @Query('numberId') numberId?: string,
  ) {
    return this.svc.listCertificates(tenantId, numberId);
  }

  @Post('certificates')
  request(@Param('tenantId') tenantId: string, @Body() body: RequestCertificateDto) {
    return this.svc.requestCertificate(tenantId, body);
  }

  @Patch('certificates/:id/activate')
  activate(@Param('id') id: string, @Body() body: ActivateCertificateDto) {
    return this.svc.activateCertificate(id, {
      ...body, expiresAt: new Date(body.expiresAt),
    });
  }

  @Patch('certificates/:id/revoke')
  revoke(@Param('id') id: string, @Body('reason') reason: string) {
    return this.svc.revokeCertificate(id, reason);
  }

  @Get('token-log/stats')
  tokenStats(
    @Param('tenantId') tenantId: string,
    @Query('from') from: string,
    @Query('to') to: string,
  ) {
    return this.svc.tokenLogStats(tenantId, new Date(from), new Date(to));
  }

  @Get('cnam')
  listCnam(@Param('tenantId') tenantId: string) {
    return this.svc.listCnam(tenantId);
  }

  @Post('cnam')
  registerCnam(@Param('tenantId') tenantId: string, @Body() body: RegisterCnamDto) {
    return this.svc.registerCnam(tenantId, body);
  }

  @Patch('cnam/:id/status')
  updateCnamStatus(@Param('id') id: string, @Body() body: UpdateCnamStatusDto) {
    return this.svc.updateCnamStatus(id, body.status, body.reason);
  }

  @Get('robocall-mitigation')
  listRobocallRegistrations(@Param('tenantId') tenantId: string) {
    return this.svc.listRobocallRegistrations(tenantId);
  }

  @Post('robocall-mitigation')
  registerRobocallMitigation(
    @Param('tenantId') tenantId: string,
    @Body() body: RegisterRobocallDto,
  ) {
    return this.svc.registerRobocallMitigation(tenantId, body);
  }
}

@Controller('internal/stir-shaken')
export class StirShakenInternalController {
  constructor(private readonly svc: StirShakenService) {}

  @Post('sweep-expired-certs')
  @HttpCode(HttpStatus.OK)
  sweepExpired() {
    return this.svc.sweepExpiredCertificates();
  }

  @Post('log-token')
  @HttpCode(HttpStatus.NO_CONTENT)
  logToken(@Body() body: {
    tenantId: string; messageId?: string; callId?: string;
    fromNumber: string; toNumber: string; attestation: 'A' | 'B' | 'C'; rawToken: string;
  }) {
    return this.svc.logToken(body.tenantId, body);
  }
}
