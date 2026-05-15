// Webhook signing-secret rotation endpoints. Mounted on the existing
// webhook resource so the dashboard's webhook editor can manage secrets
// alongside topics + retry policy.

import { Body, Controller, Delete, Get, HttpCode, Param, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { IsInt, IsOptional, Max, Min } from 'class-validator';
import { WebhookRotationService } from './webhook-rotation.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class RotateDto {
  @IsOptional() @IsInt() @Min(60) @Max(60 * 60 * 24 * 30)
  overlapSeconds?: number;
}

@ApiTags('webhooks')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/webhooks/:webhookId/secrets')
export class WebhookRotationController {
  constructor(private readonly rotation: WebhookRotationService) {}

  @Get()
  @ApiOperation({
    summary:
      'List signing secrets for a webhook with their rotation state. Raw secret values are ' +
      'never returned after creation — copy them from the rotate response.',
  })
  list(@Param('tenantId') tenantId: string, @Param('webhookId') webhookId: string) {
    return this.rotation.list(tenantId, webhookId);
  }

  @Post('rotate')
  @Audit('webhook.rotate_secret', { resourceType: 'Webhook' })
  @ApiOperation({
    summary:
      'Rotate the signing secret. The previous secret stays valid for `overlapSeconds` (default ' +
      '24 h) so customer endpoints can switch over without dropped deliveries. The response is ' +
      'the *only* time the new raw secret is returned.',
  })
  rotate(
    @Param('tenantId') tenantId: string,
    @Param('webhookId') webhookId: string,
    @Body() dto: RotateDto,
  ) {
    return this.rotation.rotate(tenantId, webhookId, dto.overlapSeconds);
  }

  @Delete(':secretId')
  @HttpCode(200)
  @Audit('webhook.revoke_secret', { resourceType: 'Webhook' })
  @ApiOperation({
    summary:
      'Force-revoke a signing secret. Use this to cut a rotation short or invalidate a ' +
      'leaked key. Customer endpoints verifying against this secret will start to fail.',
  })
  revoke(
    @Param('tenantId') tenantId: string,
    @Param('webhookId') webhookId: string,
    @Param('secretId') secretId: string,
  ) {
    return this.rotation.revoke(tenantId, webhookId, secretId);
  }
}
