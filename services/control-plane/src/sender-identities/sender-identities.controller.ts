import {
  Body,
  Controller,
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
  IsObject,
  IsOptional,
  IsString,
} from 'class-validator';
import {
  SenderIdentitiesService,
  type IdentityStatus,
  type VerificationResult,
} from './sender-identities.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreateIdentityDto {
  @IsString() projectId!: string;
  @IsString() kind!: string;
  @IsString() displayName!: string;
  @IsString() address!: string;
  @IsOptional() @IsString() provider?: string;
  @IsOptional() @IsString() providerId?: string;
  @IsOptional() @IsArray() capabilities?: string[];
  @IsOptional() @IsString() countryCode?: string;
  @IsOptional() @IsBoolean() isDefault?: boolean;
  @IsOptional() @IsObject() configJson?: Record<string, unknown>;
  @IsOptional() @IsString() notes?: string;
}

class TransitionDto {
  @IsIn(['PENDING','VERIFYING','ACTIVE','SUSPENDED','RETIRED','REJECTED'])
  status!: IdentityStatus;
  @IsOptional() @IsString() reason?: string;
}

class VerificationResultDto {
  @IsIn(['PASSED','FAILED','SKIPPED']) result!: VerificationResult;
  @IsOptional() @IsString() detail?: string;
}

class AddVerificationDto {
  @IsString() checkKind!: string;
  @IsOptional() @IsString() nextCheckAt?: string;
}

@ApiTags('sender-identities')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/sender-identities')
export class SenderIdentitiesController {
  constructor(private readonly svc: SenderIdentitiesService) {}

  @Get()
  list(
    @Param('tenantId') tenantId: string,
    @Query('projectId') projectId: string,
    @Query('kind') kind?: string,
    @Query('status') status?: IdentityStatus,
  ) {
    return this.svc.listIdentities(tenantId, projectId, { kind, status });
  }

  @Get(':id')
  get(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.svc.getIdentity(id, tenantId);
  }

  @Post()
  @Audit('sender_identity.create', { resourceType: 'SenderIdentity' })
  create(@Param('tenantId') tenantId: string, @Body() dto: CreateIdentityDto) {
    return this.svc.createIdentity({ tenantId, ...dto });
  }

  @Post(':id/status')
  @HttpCode(200)
  @Audit('sender_identity.transition', { resourceType: 'SenderIdentity' })
  transition(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: TransitionDto,
    @Query('actorId') actorId?: string,
  ) {
    return this.svc.transition(id, tenantId, dto.status, dto.reason, actorId);
  }

  @Post(':id/set-default')
  @HttpCode(200)
  @Audit('sender_identity.set_default', { resourceType: 'SenderIdentity' })
  setDefault(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Query('projectId') projectId: string,
  ) {
    return this.svc.setDefault(id, tenantId, projectId);
  }

  @Get(':id/events')
  listEvents(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.svc.listEvents(id, tenantId);
  }

  // ---------- Verifications ------------------------------------------------

  @Get(':id/verifications')
  listVerifications(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.svc.listVerifications(id, tenantId);
  }

  @Post(':id/verifications')
  @Audit('sender_identity.verification.add', { resourceType: 'SenderIdentityVerification' })
  addVerification(@Param('id') identityId: string, @Body() dto: AddVerificationDto) {
    return this.svc.addVerification(identityId, dto.checkKind, dto.nextCheckAt);
  }

  @Post('verifications/:verificationId/result')
  @HttpCode(200)
  @Audit('sender_identity.verification.result', { resourceType: 'SenderIdentityVerification' })
  recordResult(
    @Param('verificationId') id: string,
    @Body() dto: VerificationResultDto,
  ) {
    return this.svc.recordVerificationResult(id, dto.result, dto.detail);
  }
}

// ---------- Internal: verification sweep ---------------------------------

@ApiTags('sender-identities')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('internal/sender-identities')
export class SenderIdentitiesInternalController {
  constructor(private readonly svc: SenderIdentitiesService) {}

  @Post('sweep-verifications')
  @HttpCode(200)
  @ApiOperation({ summary: 'Cron-callable: run pending verification checks, auto-activate on all-passed.' })
  sweep() {
    return this.svc.sweepVerifications();
  }
}
