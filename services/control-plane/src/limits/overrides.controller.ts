import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import type { Request } from 'express';
import { RateLimitOverridesService } from './overrides.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreateDto {
  @IsOptional() @IsUUID() projectId?: string;
  @IsOptional() @IsIn(['EMAIL', 'SMS', 'WHATSAPP', 'PUSH', 'VOICE', 'RCS']) channel?: string;
  @IsOptional() @IsString() @Matches(/^\//) endpointPattern?: string;
  @IsOptional() @IsInt() @Min(1) @Max(100_000) rps?: number;
  @IsOptional() @IsInt() @Min(1) @Max(6_000_000) rpm?: number;
  @IsOptional() @IsInt() @Min(1) @Max(100_000) burst?: number;
  @IsString() @MinLength(6) @MaxLength(280) reason!: string;
  @IsOptional() @IsString() expiresAt?: string;
}

class UpdateDto {
  @IsOptional() @IsInt() @Min(1) @Max(100_000) rps?: number;
  @IsOptional() @IsInt() @Min(1) @Max(6_000_000) rpm?: number;
  @IsOptional() @IsInt() @Min(1) @Max(100_000) burst?: number;
  @IsOptional() @IsString() @MinLength(6) @MaxLength(280) reason?: string;
  @IsOptional() @IsString() expiresAt?: string | null;
  @IsOptional() @IsBoolean() enabled?: boolean;
}

@ApiTags('rate-limit-overrides')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/rate-limit-overrides')
export class RateLimitOverridesController {
  constructor(private readonly overrides: RateLimitOverridesService) {}

  @Get()
  list(@Param('tenantId') tenantId: string) {
    return this.overrides.list(tenantId);
  }

  @Post()
  @Audit('rate_limit.override_create', { resourceType: 'RateLimitOverride' })
  @ApiOperation({
    summary:
      'Add a rate-limit override. Required: rps or rpm, plus a reason >= 6 characters so the ' +
      'audit log can answer "why is this Starter customer doing 200 rps?"',
  })
  create(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Body() dto: CreateDto,
  ) {
    const user = req.user as { id: string };
    return this.overrides.create({ tenantId, ...dto, createdBy: user.id });
  }

  @Patch(':id')
  @Audit('rate_limit.override_update', { resourceType: 'RateLimitOverride' })
  update(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: UpdateDto,
  ) {
    return this.overrides.update(tenantId, id, dto);
  }

  @Delete(':id')
  @HttpCode(204)
  @Audit('rate_limit.override_delete', { resourceType: 'RateLimitOverride' })
  async remove(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    await this.overrides.remove(tenantId, id);
  }

  @Get('resolve')
  @ApiOperation({
    summary:
      'Resolve which override a hypothetical request would hit. The dashboard\'s rate-limit ' +
      'page surfaces this so operators can sanity-check before they ship a change.',
  })
  resolve(
    @Param('tenantId') tenantId: string,
    @Query('projectId') projectId?: string,
    @Query('channel') channel?: string,
    @Query('endpointPath') endpointPath?: string,
  ) {
    return this.overrides.resolve({ tenantId, projectId, channel, endpointPath });
  }
}
