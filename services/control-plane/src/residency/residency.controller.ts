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
import { IsIn, IsInt, IsNumber, IsObject, IsOptional, IsString, Matches, MaxLength } from 'class-validator';
import type { Request } from 'express';
import { ResidencyMigrationService, type MigrationPhase } from './residency.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreateDto {
  @IsString() @Matches(/^[a-z]{2}-[a-z]+-\d$/) destinationRegion!: string;
}

class AdvanceDto {
  @IsIn(['BACKFILL', 'CUTOVER', 'VERIFY', 'CLEANUP', 'COMPLETED', 'FAILED', 'ROLLED_BACK'])
  nextPhase!: MigrationPhase;
  @IsString() @MaxLength(500) note!: string;
  @IsOptional() @IsInt() backfillLagSeconds?: number;
  @IsOptional() @IsObject() parityChecks?: Record<string, unknown>;
}

class RollbackDto {
  @IsString() @MaxLength(500) note!: string;
}

@ApiTags('residency')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/residency-migrations')
export class ResidencyMigrationController {
  constructor(private readonly residency: ResidencyMigrationService) {}

  @Get()
  list(@Param('tenantId') tenantId: string) {
    return this.residency.list(tenantId);
  }

  @Get('active')
  @ApiOperation({
    summary:
      'Get the in-flight migration (one allowed per tenant) — null when none exists. The ' +
      'compliance vault tile that says "Moving us-east-1 → eu-west-1, 92% backfilled" reads here.',
  })
  active(@Param('tenantId') tenantId: string) {
    return this.residency.active(tenantId);
  }

  @Post()
  @Audit('residency.start_migration', { resourceType: 'Tenant' })
  @ApiOperation({
    summary:
      'Kick off a residency migration. Refused if one is already in flight (unique-active ' +
      'index). The destination-region worker takes over from PROVISION; the dashboard polls ' +
      'this row for phase + lag updates.',
  })
  create(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Body() dto: CreateDto,
  ) {
    const user = req.user as { id: string };
    return this.residency.create({
      tenantId,
      destinationRegion: dto.destinationRegion,
      requestedBy: user.id,
    });
  }

  @Post(':id/advance')
  @HttpCode(200)
  @Audit('residency.advance_phase', { resourceType: 'Tenant' })
  @ApiOperation({
    summary:
      'Worker-only — advance the migration to the next phase with a note. Refuses transitions ' +
      'outside the allowed graph (e.g. CUTOVER → CLEANUP without VERIFY first).',
  })
  advance(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: AdvanceDto,
  ) {
    return this.residency.advance({ tenantId, id, ...dto });
  }

  @Post(':id/rollback')
  @HttpCode(200)
  @Audit('residency.rollback', { resourceType: 'Tenant' })
  rollback(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: RollbackDto,
  ) {
    return this.residency.rollback({ tenantId, id, note: dto.note });
  }

  @Get('cutover-guard')
  @ApiOperation({
    summary:
      'Hot-path read — the message dispatcher hits this before every send to honor the ≤ 60s ' +
      'pause window during CUTOVER. Returns paused:false outside CUTOVER.',
  })
  cutoverGuard(@Param('tenantId') tenantId: string) {
    return this.residency.cutoverGuard(tenantId);
  }
}
