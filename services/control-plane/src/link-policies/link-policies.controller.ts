import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { LinkPoliciesService, type LinkVerdict } from './link-policies.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreateDto {
  @IsIn(['ALLOW', 'DENY', 'WARN']) verdict!: LinkVerdict;
  @IsString() @MaxLength(256) pattern!: string;
  @IsOptional() @IsInt() @Min(1) @Max(10_000) priority?: number;
  @IsOptional() @IsString() @MaxLength(280) reason?: string;
}

class CheckDto {
  @IsOptional() @IsString() @MaxLength(2_000_000) bodyHtml?: string;
  @IsOptional() @IsString() @MaxLength(2_000_000) bodyText?: string;
}

@ApiTags('link-policies')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/link-policies')
export class LinkPoliciesController {
  constructor(private readonly policies: LinkPoliciesService) {}

  @Get()
  list(@Param('tenantId') tenantId: string, @Param('projectId') projectId: string) {
    return this.policies.list(tenantId, projectId);
  }

  @Post()
  @Audit('link_policy.create', { resourceType: 'LinkPolicy' })
  @ApiOperation({
    summary:
      'Add a policy. Patterns: bare domain (`example.com`), wildcard subdomain ' +
      '(`*.example.com`), or host+path-prefix (`example.com/promo`). DENY hard-blocks the ' +
      'send; WARN surfaces a non-blocking finding in the email scorer.',
  })
  create(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: CreateDto,
  ) {
    return this.policies.create({ tenantId, projectId, ...dto });
  }

  @Delete(':id')
  @HttpCode(204)
  @Audit('link_policy.delete', { resourceType: 'LinkPolicy' })
  async remove(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    await this.policies.remove(tenantId, id);
  }

  @Post('check')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Extract every URL from the supplied body and evaluate against the policy list. ' +
      'Aggregate verdict is the worst per-URL verdict; per-URL verdicts let the dashboard ' +
      'highlight the offenders inline.',
  })
  check(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: CheckDto,
  ) {
    return this.policies.check({ tenantId, projectId, ...dto });
  }
}
