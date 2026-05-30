import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  Min,
} from 'class-validator';
import type { Request } from 'express';
import {
  ResellerAccountsService,
  type BillingMode,
  type RelationshipState,
} from './reseller-accounts.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreateRelationshipDto {
  @IsUUID() childTenantId!: string;
  @IsOptional() @IsInt() @Min(0) @Max(100_000) marginBps?: number;
  @IsOptional() @IsIn(['PASS_THROUGH', 'AGENCY_BILLED']) billingMode?: BillingMode;
  @IsOptional() @IsObject() whitelabelBrand?: Record<string, unknown>;
  @IsOptional() @IsObject() permissions?: Record<string, unknown>;
}

class PermissionsDto {
  @IsObject() permissions!: Record<string, unknown>;
}

class MarginDto {
  @IsInt() @Min(0) @Max(100_000) marginBps!: number;
}

class StateDto {
  @IsIn(['ACTIVE', 'PAUSED', 'TERMINATED']) state!: RelationshipState;
}

class RecordMarginDto {
  @IsString() periodStart!: string;
  @IsString() periodEnd!: string;
  @IsInt() @Min(0) platformCostCents!: number;
  @IsInt() @Min(0) agencyMarginCents!: number;
}

class InvoicedDto {
  @IsString() invoiceRef!: string;
}

@ApiTags('reseller-accounts')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/reseller')
export class ResellerAccountsController {
  constructor(private readonly reseller: ResellerAccountsService) {}

  @Get('children')
  @ApiOperation({
    summary:
      'Children of this tenant (i.e. tenant-acting-as-agency). One-level ' +
      'hierarchy only — children cannot have grandchildren.',
  })
  children(@Param('tenantId') tenantId: string) {
    return this.reseller.childrenOf(tenantId);
  }

  @Get('parent')
  parent(@Param('tenantId') tenantId: string) {
    return this.reseller.parentOf(tenantId);
  }

  @Post('relationships')
  @Audit('reseller.relationship.create', { resourceType: 'ResellerRelationship' })
  create(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Body() dto: CreateRelationshipDto,
  ) {
    const user = req.user as { id: string };
    return this.reseller.createRelationship({
      parentTenantId: tenantId,
      childTenantId: dto.childTenantId,
      marginBps: dto.marginBps,
      billingMode: dto.billingMode,
      whitelabelBrand: dto.whitelabelBrand,
      permissions: dto.permissions,
      createdBy: user.id,
    });
  }

  @Post('relationships/:relationshipId/permissions')
  @Audit('reseller.permissions.update', { resourceType: 'ResellerRelationship' })
  updatePermissions(
    @Param('tenantId') tenantId: string,
    @Param('relationshipId') relationshipId: string,
    @Body() dto: PermissionsDto,
  ) {
    return this.reseller.updatePermissions({
      parentTenantId: tenantId,
      relationshipId,
      permissions: dto.permissions,
    });
  }

  @Post('relationships/:relationshipId/margin')
  @Audit('reseller.margin.update', { resourceType: 'ResellerRelationship' })
  updateMargin(
    @Param('tenantId') tenantId: string,
    @Param('relationshipId') relationshipId: string,
    @Body() dto: MarginDto,
  ) {
    return this.reseller.updateMargin({
      parentTenantId: tenantId,
      relationshipId,
      marginBps: dto.marginBps,
    });
  }

  @Post('relationships/:relationshipId/state')
  @Audit('reseller.state', { resourceType: 'ResellerRelationship' })
  setState(
    @Param('tenantId') tenantId: string,
    @Param('relationshipId') relationshipId: string,
    @Body() dto: StateDto,
  ) {
    return this.reseller.setState({
      parentTenantId: tenantId,
      relationshipId,
      state: dto.state,
    });
  }

  @Get('children/:childId/permission/:permission')
  canAct(
    @Param('tenantId') tenantId: string,
    @Param('childId') childId: string,
    @Param('permission') permission: string,
  ) {
    return this.reseller.canActOnChild({
      parentTenantId: tenantId,
      childTenantId: childId,
      permission,
    });
  }

  @Post('relationships/:relationshipId/margin-ledger')
  recordMargin(
    @Param('relationshipId') relationshipId: string,
    @Body() dto: RecordMarginDto,
  ) {
    return this.reseller.recordMargin({ relationshipId, ...dto });
  }

  @Post('margin-rows/:id/invoiced')
  @Audit('reseller.margin.invoiced', { resourceType: 'ResellerMarginRow' })
  markInvoiced(@Param('id') id: string, @Body() dto: InvoicedDto) {
    return this.reseller.markMarginInvoiced({ id, invoiceRef: dto.invoiceRef });
  }

  @Get('relationships/:relationshipId/margin-history')
  marginHistory(
    @Param('relationshipId') relationshipId: string,
    @Query('limit') limit?: string,
  ) {
    return this.reseller.marginHistory({
      relationshipId,
      limit: limit ? Number(limit) : undefined,
    });
  }
}
