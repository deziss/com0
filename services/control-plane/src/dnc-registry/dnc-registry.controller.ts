import {
  Body,
  Controller,
  Delete,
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
  IsIn,
  IsObject,
  IsOptional,
  IsString,
} from 'class-validator';
import {
  DncRegistryService,
  type RegistryKind,
  type RegistryStatus,
  type DncAction,
} from './dnc-registry.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreateRegistryDto {
  @IsString() code!: string;
  @IsString() displayName!: string;
  @IsIn(['FEDERAL', 'STATE', 'WIRELESS', 'INDUSTRY']) kind!: RegistryKind;
  @IsString() country!: string;
  @IsOptional() @IsString() region?: string;
  @IsOptional() @IsString() syncMode?: string;
  @IsOptional() @IsString() syncEndpoint?: string;
  @IsOptional() @IsIn(['BLOCK', 'WARN']) defaultAction?: DncAction;
  @IsOptional() @IsString() syncInterval?: string;
}

class SetStatusDto {
  @IsIn(['ACTIVE', 'DISABLED']) status!: RegistryStatus;
}

class BulkLoadHashedDto {
  @IsArray() e164Numbers!: string[];
}

class BulkLoadPlainDto {
  @IsArray() e164Numbers!: string[];
  @IsOptional() @IsObject() metadataJson?: Record<string, unknown>;
}

class UpsertSubscriptionDto {
  @IsIn(['BLOCK', 'WARN', 'IGNORE']) action!: DncAction;
  @IsOptional() @IsString() reason?: string;
}

class CheckNumberDto {
  @IsString() phoneNumber!: string;
  @IsString() channel!: string;
  @IsOptional() @IsString() projectId?: string;
}

// ---------- Admin: registry management ------------------------------------

@ApiTags('dnc-registry')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('admin/dnc-registries')
export class DncRegistryAdminController {
  constructor(private readonly dnc: DncRegistryService) {}

  @Get()
  list(@Query('status') status?: RegistryStatus) {
    return this.dnc.listRegistries(status);
  }

  @Get(':id')
  get(@Param('id') id: string) {
    return this.dnc.getRegistry(id);
  }

  @Post()
  @Audit('dnc_registry.create', { resourceType: 'DncRegistry' })
  create(@Body() dto: CreateRegistryDto) {
    return this.dnc.createRegistry(dto);
  }

  @Post(':id/status')
  @HttpCode(200)
  @Audit('dnc_registry.set_status', { resourceType: 'DncRegistry' })
  setStatus(@Param('id') id: string, @Body() dto: SetStatusDto) {
    return this.dnc.setStatus(id, dto.status);
  }

  @Post(':id/bulk-load-hashed')
  @HttpCode(200)
  @ApiOperation({ summary: 'Bulk-load hashed E.164 numbers (Federal DNC or large lists).' })
  @Audit('dnc_registry.bulk_load_hashed', { resourceType: 'DncRegistry' })
  bulkLoadHashed(@Param('id') id: string, @Body() dto: BulkLoadHashedDto) {
    return this.dnc.bulkLoadHashed({ registryId: id, e164Numbers: dto.e164Numbers });
  }

  @Post(':id/bulk-load-plain')
  @HttpCode(200)
  @ApiOperation({ summary: 'Bulk-load plain E.164 numbers (small state DNCs).' })
  @Audit('dnc_registry.bulk_load_plain', { resourceType: 'DncRegistry' })
  bulkLoadPlain(@Param('id') id: string, @Body() dto: BulkLoadPlainDto) {
    return this.dnc.bulkLoadPlain({ registryId: id, ...dto });
  }
}

// ---------- Tenant: subscriptions + block log ----------------------------

@ApiTags('dnc-registry')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/dnc')
export class DncRegistryTenantController {
  constructor(private readonly dnc: DncRegistryService) {}

  @Get('subscriptions')
  listSubscriptions(@Param('tenantId') tenantId: string) {
    return this.dnc.listSubscriptions(tenantId);
  }

  @Post('subscriptions/:registryId')
  @Audit('dnc_registry.subscription.upsert', { resourceType: 'DncTenantSubscription' })
  upsertSubscription(
    @Param('tenantId') tenantId: string,
    @Param('registryId') registryId: string,
    @Body() dto: UpsertSubscriptionDto,
  ) {
    return this.dnc.upsertSubscription(tenantId, registryId, dto.action, dto.reason);
  }

  @Delete('subscriptions/:registryId')
  @HttpCode(204)
  @Audit('dnc_registry.subscription.delete', { resourceType: 'DncTenantSubscription' })
  async deleteSubscription(
    @Param('tenantId') tenantId: string,
    @Param('registryId') registryId: string,
  ) {
    await this.dnc.deleteSubscription(tenantId, registryId);
  }

  @Get('block-events')
  listBlockEvents(@Param('tenantId') tenantId: string, @Query('limit') limit?: string) {
    return this.dnc.listBlockEvents(tenantId, limit ? parseInt(limit, 10) : 50);
  }
}

// ---------- Internal: dispatcher check -----------------------------------

@ApiTags('dnc-registry')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('internal/dnc')
export class DncRegistryInternalController {
  constructor(private readonly dnc: DncRegistryService) {}

  @Post('check')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Dispatcher hot-path: check whether a number is on any active DNC ' +
      'registry for the given tenant. Records a block_event if matched.',
  })
  check(
    @Query('tenantId') tenantId: string,
    @Body() dto: CheckNumberDto,
  ) {
    return this.dnc.checkNumber({ tenantId, ...dto });
  }
}
