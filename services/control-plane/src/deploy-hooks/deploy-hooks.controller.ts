import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Param,
  Post,
  Query,
  RawBodyRequest,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  IsArray,
  IsBoolean,
  IsIn,
  IsObject,
  IsOptional,
  IsString,
  MinLength,
} from 'class-validator';
import type { Request } from 'express';
import {
  DeployHooksService,
  type DeployAction,
  type DeploySource,
} from './deploy-hooks.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreateDeployHookDto {
  @IsString() name!: string;
  @IsIn(['GITHUB', 'GITLAB', 'VERCEL', 'BITBUCKET', 'GENERIC']) source!: DeploySource;
  @IsString() @MinLength(24) secret!: string;
  @IsOptional() @IsString() projectId?: string;
  @IsOptional() @IsArray() eventFilter?: string[];
  @IsOptional() @IsArray() actions?: DeployAction[];
}

class ToggleDto {
  @IsBoolean() enabled!: boolean;
}

@ApiTags('deploy-hooks')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/deploy-hooks')
export class DeployHooksController {
  constructor(private readonly hooks: DeployHooksService) {}

  @Get()
  @ApiOperation({
    summary:
      'List registered deploy hooks. Each hook has its own signing secret ' +
      'and action list; it\'s safe to have one per environment (dev/staging/prod).',
  })
  list(
    @Param('tenantId') tenantId: string,
    @Query('projectId') projectId?: string,
  ) {
    return this.hooks.list({ tenantId, projectId });
  }

  @Post()
  @Audit('deploy_hook.create', { resourceType: 'DeployHook' })
  @ApiOperation({
    summary:
      'Register a deploy hook. The response includes the plaintext secret ' +
      'exactly once — store it in your CI secrets immediately.',
  })
  create(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Body() dto: CreateDeployHookDto,
  ) {
    const user = req.user as { id: string };
    return this.hooks.create({ ...dto, tenantId, createdBy: user.id });
  }

  @Post(':id/toggle')
  @HttpCode(204)
  @Audit('deploy_hook.toggle', { resourceType: 'DeployHook' })
  toggle(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: ToggleDto,
  ) {
    return this.hooks.setEnabled({ tenantId, id, enabled: dto.enabled });
  }

  @Delete(':id')
  @Audit('deploy_hook.delete', { resourceType: 'DeployHook' })
  delete(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.hooks.delete({ tenantId, id });
  }

  @Get(':id/events')
  @ApiOperation({
    summary:
      'Recent events received by this hook — useful for debugging ' +
      '"why did the channel pause not fire?" or verifying CI is posting correctly.',
  })
  events(
    @Param('tenantId') tenantId: string,
    @Param('id') hookId: string,
    @Query('limit') limit?: string,
  ) {
    return this.hooks.recentEvents({
      tenantId,
      hookId,
      limit: limit ? Number(limit) : undefined,
    });
  }
}

// Public receiver — no JWT, just HMAC verification.
@ApiTags('deploy-hooks')
@Controller('webhooks/deploy')
export class DeployHooksReceiverController {
  constructor(private readonly hooks: DeployHooksService) {}

  @Post(':hookId')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Public endpoint that CI/CD pipelines POST deploy events to. ' +
      'Verified via HMAC-SHA256 over the raw body. Responds immediately ' +
      '(actions run synchronously but are fast); returns 200 with eventId.',
  })
  receive(
    @Param('hookId') hookId: string,
    @Headers('x-com0-signature') signature: string | undefined,
    @Headers('x-hub-signature-256') githubSignature: string | undefined,
    @Req() req: RawBodyRequest<Request>,
  ) {
    const sigHeader = signature ?? githubSignature;
    return this.hooks.receive({
      hookId,
      signatureHeader: sigHeader,
      body: req.rawBody ?? Buffer.alloc(0),
      source: 'GENERIC',
    });
  }
}
