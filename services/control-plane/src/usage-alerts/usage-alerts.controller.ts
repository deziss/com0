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
  IsArray,
  IsBoolean,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import type { Request } from 'express';
import {
  UsageAlertsService,
  type AlertType,
  type ThresholdMode,
  type NotifyTarget,
  type ResetMode,
} from './usage-alerts.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreateAlertDto {
  @IsString() @MaxLength(120) name!: string;
  @IsString() metric!: string;
  @IsIn(['SOFT', 'HARD']) alertType!: AlertType;
  @IsNumber() @Min(0) threshold!: number;
  @IsOptional() @IsIn(['ABSOLUTE', 'PERCENT']) thresholdMode?: ThresholdMode;
  @IsOptional() @IsArray() notifyTargets?: NotifyTarget[];
  @IsOptional() @IsIn(['BILLING_PERIOD', 'MANUAL']) resetMode?: ResetMode;
  @IsOptional() @IsNumber() @Min(1) @Max(10080) cooldownMinutes?: number;
  @IsOptional() @IsString() projectId?: string;
}

class UpdateAlertDto {
  @IsOptional() @IsString() @MaxLength(120) name?: string;
  @IsOptional() @IsNumber() @Min(0) threshold?: number;
  @IsOptional() @IsArray() notifyTargets?: NotifyTarget[];
  @IsOptional() @IsBoolean() enabled?: boolean;
  @IsOptional() @IsNumber() @Min(1) @Max(10080) cooldownMinutes?: number;
}

@ApiTags('usage-alerts')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/usage-alerts')
export class UsageAlertsController {
  constructor(private readonly alerts: UsageAlertsService) {}

  @Get()
  @ApiOperation({
    summary:
      'List usage threshold alerts. SOFT alerts notify; HARD alerts block ' +
      'further sends on the dimension until the period resets or the operator ' +
      'manually clears the trigger.',
  })
  list(
    @Param('tenantId') tenantId: string,
    @Query('projectId') projectId?: string,
  ) {
    return this.alerts.list(tenantId, projectId);
  }

  @Post()
  @Audit('usage_alert.create', { resourceType: 'UsageAlert' })
  create(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Body() dto: CreateAlertDto,
  ) {
    const user = req.user as { id: string };
    return this.alerts.create({ ...dto, tenantId, createdBy: user.id });
  }

  @Patch(':id')
  @Audit('usage_alert.update', { resourceType: 'UsageAlert' })
  update(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: UpdateAlertDto,
  ) {
    return this.alerts.update({ tenantId, id, ...dto });
  }

  @Delete(':id')
  @HttpCode(204)
  @Audit('usage_alert.delete', { resourceType: 'UsageAlert' })
  delete(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.alerts.delete(tenantId, id);
  }

  @Post(':id/reset')
  @HttpCode(204)
  @Audit('usage_alert.reset', { resourceType: 'UsageAlert' })
  @ApiOperation({
    summary:
      'Manually clear a triggered alert. Use this to resume sends after a ' +
      'HARD alert fires and you\'ve investigated the spike.',
  })
  reset(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.alerts.resetAlert(tenantId, id);
  }
}
