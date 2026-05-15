// Operator-facing test endpoints for the webhook v2 filter +
// transform DSLs. The dashboard's webhook editor calls /preview as the
// operator types so they see the filtered/transformed shape before
// activating.

import { Body, Controller, HttpCode, Param, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { IsObject, IsOptional } from 'class-validator';
import { WebhookTransformService, type FilterExpr } from './transform.service.js';

class PreviewDto {
  @IsObject() event!: Record<string, unknown>;
  @IsOptional() @IsObject() filter?: FilterExpr;
  @IsOptional() @IsObject() transform?: Record<string, unknown>;
}

class ValidateFilterDto {
  @IsObject() filter!: FilterExpr;
}

class ValidateTransformDto {
  @IsObject() transform!: Record<string, unknown>;
}

@ApiTags('webhooks')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/webhooks/v2')
export class WebhookTransformController {
  constructor(private readonly transform: WebhookTransformService) {}

  @Post('preview')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Preview the filter + transform on a sample event. Returns whether the filter passes ' +
      'and the reshaped payload that would actually go to the customer endpoint.',
  })
  preview(@Param('tenantId') _tenantId: string, @Body() dto: PreviewDto) {
    const passes = this.transform.apply(dto.filter ?? null, dto.event);
    const reshaped = passes && dto.transform ? this.transform.reshape(dto.transform, dto.event) : null;
    return { passes, reshaped };
  }

  @Post('validate-filter')
  @HttpCode(200)
  validateFilter(@Body() dto: ValidateFilterDto) {
    this.transform.validateFilter(dto.filter);
    return { ok: true };
  }

  @Post('validate-transform')
  @HttpCode(200)
  validateTransform(@Body() dto: ValidateTransformDto) {
    this.transform.validateTransform(dto.transform);
    return { ok: true };
  }
}
