import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { ArrayMinSize, IsArray, IsOptional, IsString } from 'class-validator';
import type { Request } from 'express';
import { OAuthAppsService } from './oauth-apps.service.js';
import { Audit } from '../audit/audit.interceptor.js';
import { StepUp } from '../step-up-auth/step-up.guard.js';

class RegisterAppDto {
  @IsString() name!: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsString() homepageUrl?: string;
  @IsOptional() @IsString() logoUrl?: string;
  @IsArray() @ArrayMinSize(1) redirectUris!: string[];
  @IsArray() @ArrayMinSize(1) allowedScopes!: string[];
}

class BeginAuthorizeDto {
  @IsString() clientId!: string;
  @IsString() redirectUri!: string;
  @IsArray() requestedScopes!: string[];
}

class ApproveAuthorizeDto {
  @IsString() clientId!: string;
  @IsString() redirectUri!: string;
  @IsArray() scopes!: string[];
}

class ExchangeCodeDto {
  @IsString() clientId!: string;
  @IsString() clientSecret!: string;
  @IsString() code!: string;
  @IsString() redirectUri!: string;
}

class RefreshDto {
  @IsString() clientId!: string;
  @IsString() clientSecret!: string;
  @IsString() refreshToken!: string;
}

class RevokeGrantDto {
  @IsString() reason!: string;
}

@ApiTags('oauth-apps')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/oauth/apps')
export class OAuthAppsController {
  constructor(private readonly oauth: OAuthAppsService) {}

  @Post()
  @Audit('oauth.app.register', { resourceType: 'OAuthApp' })
  @ApiOperation({
    summary:
      'Register a new OAuth app. Returns the client_secret ONCE; copy it ' +
      'into your secrets manager. Rotation is a separate flow.',
  })
  register(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Body() dto: RegisterAppDto,
  ) {
    const user = req.user as { id: string };
    return this.oauth.registerApp({ ...dto, ownerTenantId: tenantId, createdBy: user.id });
  }

  @Get()
  listOwned(@Param('tenantId') tenantId: string) {
    return this.oauth.listOwnedApps(tenantId);
  }
}

// Public-ish — listed apps any tenant can install.
@ApiTags('oauth-apps')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('oauth/apps')
export class OAuthAppCatalogController {
  constructor(private readonly oauth: OAuthAppsService) {}

  @Get()
  listInstallable() {
    return this.oauth.listInstallableApps();
  }
}

// Per-tenant authorization flow + token endpoints.
@ApiTags('oauth-apps')
@Controller('oauth')
export class OAuthAuthorizeController {
  constructor(private readonly oauth: OAuthAppsService) {}

  @Post('authorize/begin')
  @UseGuards(AuthGuard('jwt'))
  @ApiBearerAuth('jwt')
  @ApiOperation({
    summary:
      'Step 1: dashboard pre-flights the consent screen. Validates the app, ' +
      'the redirect_uri, and the requested scopes before rendering the prompt.',
  })
  beginAuthorize(@Body() dto: BeginAuthorizeDto) {
    return this.oauth.beginAuthorize(dto);
  }

  @Post('authorize/approve/:tenantId')
  @UseGuards(AuthGuard('jwt'))
  @ApiBearerAuth('jwt')
  @Audit('oauth.grant.approve', { resourceType: 'OAuthGrant' })
  approveAuthorize(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Body() dto: ApproveAuthorizeDto,
  ) {
    const user = req.user as { id: string };
    return this.oauth.approveAuthorize({
      ...dto,
      tenantId,
      authorizedBy: user.id,
    });
  }

  @Post('token')
  @ApiOperation({
    summary:
      'OAuth token endpoint — handles both authorization_code exchange and ' +
      'refresh_token rotation. No JWT auth: clients identify via client_id + ' +
      'client_secret.',
  })
  exchange(@Body() body: ExchangeCodeDto | RefreshDto) {
    if ('code' in body) return this.oauth.exchangeCode(body);
    return this.oauth.refresh(body);
  }
}

// Tenant management of grants they've issued.
@ApiTags('oauth-apps')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/oauth/grants')
export class OAuthGrantsController {
  constructor(private readonly oauth: OAuthAppsService) {}

  @Get()
  list(@Param('tenantId') tenantId: string) {
    return this.oauth.listGrantsForTenant(tenantId);
  }

  @Post(':id/revoke')
  @StepUp('oauth.grant.revoke', { resourceFrom: 'params.id', type: 'OAuthGrant' })
  @Audit('oauth.grant.revoke', { resourceType: 'OAuthGrant' })
  revoke(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Param('id') grantId: string,
    @Body() dto: RevokeGrantDto,
  ) {
    const user = req.user as { id: string };
    return this.oauth.revoke({ tenantId, grantId, revokedBy: user.id, reason: dto.reason });
  }
}
