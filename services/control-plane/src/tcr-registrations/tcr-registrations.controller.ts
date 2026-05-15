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
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import {
  TcrRegistrationsService,
  type EntityType,
  type BrandStatus,
  type CampaignStatus,
} from './tcr-registrations.service.js';
import { Audit } from '../audit/audit.interceptor.js';

const ENTITY_TYPES: EntityType[] = [
  'PUBLIC_PROFIT', 'PRIVATE_PROFIT', 'NON_PROFIT', 'GOVERNMENT', 'SOLE_PROP',
];

const USE_CASES = [
  'MARKETING', 'MIXED', 'LOW_VOLUME', '2FA', 'ACCOUNT_NOTIFICATION',
  'CUSTOMER_CARE', 'DELIVERY_NOTIFICATION', 'FRAUD_ALERT', 'HIGHER_EDUCATION',
  'POLITICAL', 'POLLING_VOTING', 'PUBLIC_SERVICE', 'SECURITY_ALERT', 'CHARITY',
];

class CreateBrandDto {
  @IsString() @MaxLength(200) legalName!: string;
  @IsString() @MaxLength(200) brandName!: string;
  @IsIn(ENTITY_TYPES) entityType!: EntityType;
  @IsOptional() @IsString() @MaxLength(40) ein?: string;
  @IsOptional() @IsString() @MaxLength(2) country?: string;
  @IsOptional() @IsString() @MaxLength(80) vertical?: string;
  @IsOptional() @IsString() @MaxLength(400) website?: string;
  @IsString() @MaxLength(200) contactEmail!: string;
  @IsOptional() @IsString() @MaxLength(40) contactPhone?: string;
  @IsOptional() @IsString() projectId?: string;
}

class CreateCampaignDto {
  @IsString() brandId!: string;
  @IsIn(USE_CASES) useCase!: string;
  @IsOptional() @IsArray() subUseCases?: string[];
  @IsString() @MaxLength(2000) description!: string;
  @IsArray() sampleMessages!: string[];
  @IsOptional() @IsString() optInMessage?: string;
  @IsOptional() @IsArray() optInKeywords?: string[];
  @IsOptional() @IsBoolean() embeddedLink?: boolean;
  @IsOptional() @IsBoolean() embeddedPhone?: boolean;
  @IsOptional() @IsBoolean() affiliateMarketing?: boolean;
  @IsOptional() @IsBoolean() ageGated?: boolean;
  @IsOptional() @IsString() projectId?: string;
}

class SetBrandStatusDto {
  @IsIn(['PENDING', 'VETTED', 'UNVERIFIED', 'REJECTED', 'SUSPENDED']) status!: BrandStatus;
  @IsOptional() @IsString() tcrBrandId?: string;
  @IsOptional() vettingScore?: number;
  @IsOptional() @IsString() vettingClass?: string;
  @IsOptional() @IsString() rejectionReason?: string;
}

class SetCampaignStatusDto {
  @IsIn(['PENDING', 'ACTIVE', 'EXPIRED', 'REJECTED', 'SUSPENDED']) status!: CampaignStatus;
  @IsOptional() @IsString() tcrCampaignId?: string;
  @IsOptional() @IsString() throughputTier?: string;
  @IsOptional() dcaStatus?: Record<string, unknown>;
  @IsOptional() @IsString() rejectionReason?: string;
  @IsOptional() @IsString() expiresAt?: string;
}

class AssignNumberDto {
  @IsString() senderId!: string;
}

@ApiTags('tcr')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/tcr')
export class TcrRegistrationsController {
  constructor(private readonly tcr: TcrRegistrationsService) {}

  // ---------- Brands ------------------------------------------------------

  @Get('brands')
  listBrands(@Param('tenantId') tenantId: string) {
    return this.tcr.listBrands(tenantId);
  }

  @Get('brands/:id')
  getBrand(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.tcr.getBrand(tenantId, id);
  }

  @Post('brands')
  @Audit('tcr.brand.create', { resourceType: 'TcrBrand' })
  @ApiOperation({ summary: 'Create a 10DLC brand registration (DRAFT).' })
  createBrand(@Param('tenantId') tenantId: string, @Body() dto: CreateBrandDto) {
    return this.tcr.createBrand(tenantId, dto);
  }

  @Post('brands/:id/submit')
  @Audit('tcr.brand.submit', { resourceType: 'TcrBrand' })
  @ApiOperation({ summary: 'Submit a brand for TCR vetting.' })
  submitBrand(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.tcr.submitBrand(tenantId, id);
  }

  @Post('brands/:id/status')
  @HttpCode(204)
  @Audit('tcr.brand.set_status', { resourceType: 'TcrBrand' })
  @ApiOperation({ summary: 'Operator-only: set brand vetting status (TCR webhook landed here).' })
  async setBrandStatus(@Param('id') id: string, @Body() dto: SetBrandStatusDto) {
    await this.tcr.setBrandStatus(id, dto.status, dto);
  }

  // ---------- Campaigns ---------------------------------------------------

  @Get('campaigns')
  listCampaigns(
    @Param('tenantId') tenantId: string,
    @Query('brandId') brandId?: string,
  ) {
    return this.tcr.listCampaigns(tenantId, brandId);
  }

  @Get('campaigns/:id')
  getCampaign(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.tcr.getCampaign(tenantId, id);
  }

  @Post('campaigns')
  @Audit('tcr.campaign.create', { resourceType: 'TcrCampaign' })
  createCampaign(@Param('tenantId') tenantId: string, @Body() dto: CreateCampaignDto) {
    return this.tcr.createCampaign(tenantId, dto);
  }

  @Post('campaigns/:id/submit')
  @Audit('tcr.campaign.submit', { resourceType: 'TcrCampaign' })
  submitCampaign(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.tcr.submitCampaign(tenantId, id);
  }

  @Post('campaigns/:id/status')
  @HttpCode(204)
  @Audit('tcr.campaign.set_status', { resourceType: 'TcrCampaign' })
  async setCampaignStatus(@Param('id') id: string, @Body() dto: SetCampaignStatusDto) {
    await this.tcr.setCampaignStatus(id, dto.status, dto);
  }

  // ---------- Number binding ---------------------------------------------

  @Post('campaigns/:id/numbers')
  @HttpCode(204)
  @Audit('tcr.campaign.assign_number', { resourceType: 'TcrCampaign' })
  async assignNumber(
    @Param('tenantId') tenantId: string,
    @Param('id') campaignId: string,
    @Body() dto: AssignNumberDto,
  ) {
    await this.tcr.assignNumber(tenantId, campaignId, dto.senderId);
  }

  @Get('campaigns/:id/numbers')
  listCampaignNumbers(@Param('id') campaignId: string) {
    return this.tcr.listCampaignNumbers(campaignId);
  }

  // ---------- Poll worker (admin-only trigger) ---------------------------

  @Post('poll-once')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Manually trigger the TCR poll worker (runs daily via cron in prod).',
  })
  pollOnce() {
    return this.tcr.pollOnce();
  }
}
