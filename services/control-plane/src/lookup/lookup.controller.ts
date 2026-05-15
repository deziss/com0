// Lookup endpoints — phone + email validation, with batch variants for
// list-cleaning workflows.

import { Body, Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsString } from 'class-validator';
import { LookupService } from './lookup.service.js';

class BatchDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(1000) @IsString({ each: true })
  identifiers!: string[];
}

@ApiTags('lookup')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/lookup')
export class LookupController {
  constructor(private readonly lookup: LookupService) {}

  @Get('phone')
  @ApiOperation({
    summary:
      'Validate a phone number, infer line type (mobile / landline / VOIP / toll-free), ' +
      'and return carrier + ported flag when a provider lookup is wired. Cached 7 days.',
  })
  phone(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Query('number') number: string,
  ) {
    return this.lookup.phone(tenantId, projectId, number);
  }

  @Get('email')
  @ApiOperation({
    summary:
      'Validate an email address — syntax + MX + disposable/role detection. Cached 7 days.',
  })
  email(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Query('address') address: string,
  ) {
    return this.lookup.email(tenantId, projectId, address);
  }

  @Post('phone/batch')
  @ApiOperation({
    summary:
      'Batch phone lookup, up to 1000 numbers per call. Cache hits do not count against ' +
      'your quota — pre-warm with a list once and re-run as often as you like.',
  })
  batchPhone(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: BatchDto,
  ) {
    return this.lookup.batchPhone(tenantId, projectId, dto.identifiers);
  }

  @Post('email/batch')
  @ApiOperation({ summary: 'Batch email lookup, up to 1000 addresses per call.' })
  batchEmail(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: BatchDto,
  ) {
    return this.lookup.batchEmail(tenantId, projectId, dto.identifiers);
  }
}
