// Number management endpoints — 10DLC brand + campaign registration,
// plus number ↔ campaign assignment.

import { Body, Controller, Get, Param, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsEmail,
  IsIn,
  IsOptional,
  IsString,
  IsUrl,
  MaxLength,
} from 'class-validator';
import { NumbersService } from './numbers.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class BrandDto {
  @IsString() @MaxLength(120) legalName!: string;
  @IsString() @MaxLength(20) ein!: string;
  @IsUrl({ require_tld: false }) website!: string;
  @IsString() @MaxLength(60) vertical!: string;
  @IsEmail() contactEmail!: string;
  @IsString() @MaxLength(20) contactPhone!: string;
}

class CampaignDto {
  @IsString() brandId!: string;
  @IsIn([
    'MARKETING',
    'ACCOUNT_NOTIFICATION',
    'TWO_FACTOR_AUTH',
    'CUSTOMER_CARE',
    'DELIVERY_NOTIFICATION',
    'POLLING_VOTING',
    'PUBLIC_SERVICE',
  ])
  useCase!:
    | 'MARKETING'
    | 'ACCOUNT_NOTIFICATION'
    | 'TWO_FACTOR_AUTH'
    | 'CUSTOMER_CARE'
    | 'DELIVERY_NOTIFICATION'
    | 'POLLING_VOTING'
    | 'PUBLIC_SERVICE';

  @IsString() @MaxLength(2048) description!: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(5) @IsString({ each: true })
  sampleMessages!: string[];
  @IsString() @MaxLength(2048) optInWorkflow!: string;
  @IsString() @MaxLength(280) helpMessage!: string;

  @IsOptional() @IsArray() @IsString({ each: true })
  optOutKeywords?: string[];
}

class AssignDto {
  @IsString() campaignId!: string;
}

@ApiTags('numbers')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/numbers')
export class NumbersController {
  constructor(private readonly numbers: NumbersService) {}

  @Get()
  @ApiOperation({ summary: 'List SMS sender numbers with their 10DLC brand + campaign assignment.' })
  list(@Param('tenantId') tenantId: string, @Param('projectId') projectId: string) {
    return this.numbers.listNumbers(tenantId, projectId);
  }

  @Get('brands')
  @ApiOperation({ summary: 'List 10DLC brand registrations on this tenant.' })
  brands(@Param('tenantId') tenantId: string) {
    return this.numbers.listBrands(tenantId);
  }

  @Post('brands')
  @Audit('numbers.register_brand', { resourceType: 'TcrBrand' })
  @ApiOperation({
    summary:
      'Register a 10DLC brand with TCR. Approval is async — poll the brand row\'s status, ' +
      'or wait for the `numbers.brand_approved` audit event.',
  })
  registerBrand(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: BrandDto,
  ) {
    return this.numbers.registerBrand(tenantId, projectId, dto);
  }

  @Get('campaigns')
  @ApiOperation({ summary: 'List 10DLC campaign registrations on this tenant.' })
  campaigns(@Param('tenantId') tenantId: string) {
    return this.numbers.listCampaigns(tenantId);
  }

  @Post('campaigns')
  @Audit('numbers.register_campaign', { resourceType: 'TcrCampaign' })
  @ApiOperation({
    summary:
      'Register a 10DLC campaign — pinned to a brand id. Pick a use case that matches the ' +
      'traffic profile; switching it later requires a new campaign.',
  })
  registerCampaign(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: CampaignDto,
  ) {
    return this.numbers.registerCampaign(tenantId, projectId, { ...dto, optOutKeywords: dto.optOutKeywords ?? [] });
  }

  @Post(':senderId/assign-campaign')
  @Audit('numbers.assign_campaign', { resourceType: 'SenderIdentity' })
  @ApiOperation({
    summary:
      'Bind a number to an approved campaign. Production dispatchers refuse to send US ' +
      'A2P SMS without a campaign assignment.',
  })
  assign(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('senderId') senderId: string,
    @Body() dto: AssignDto,
  ) {
    return this.numbers.assignCampaign(tenantId, projectId, senderId, dto.campaignId);
  }
}
