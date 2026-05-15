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
import { IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';
import { AuditChainVerificationService } from './chain-verification.service.js';

class VerifyDto {
  @IsIn(['recent', 'full']) mode!: 'recent' | 'full';
  @IsOptional() @IsInt() @Min(100) @Max(10_000) recentLimit?: number;
}

@ApiTags('audit')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/audit/chain')
export class AuditChainVerificationController {
  constructor(private readonly verifier: AuditChainVerificationService) {}

  @Get('latest')
  @ApiOperation({
    summary:
      'Latest finished verification verdict. Backs the compliance vault tile that says ' +
      '"audit chain verified <when>" — a missing PASSED here is the auditor\'s first question.',
  })
  latest(@Param('tenantId') tenantId: string) {
    return this.verifier.latest(tenantId);
  }

  @Get()
  list(
    @Param('tenantId') tenantId: string,
    @Query('limit') limit?: string,
  ) {
    return this.verifier.list(tenantId, limit ? Number(limit) : undefined);
  }

  @Post('verify')
  @HttpCode(202)
  @ApiOperation({
    summary:
      'Trigger an on-demand verification. The hourly cron runs `mode=recent`; the daily cron ' +
      'runs `mode=full`. Operators can call either manually before a SOC 2 evidence pull.',
  })
  verify(@Param('tenantId') tenantId: string, @Body() dto: VerifyDto) {
    return this.verifier.verify({ tenantId, mode: dto.mode, recentLimit: dto.recentLimit });
  }
}
