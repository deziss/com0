import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Put,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  IsArray,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import type { Request } from 'express';
import { PreferenceCenterService } from './preference-center.service.js';

class UpsertConfigDto {
  @IsOptional() @IsString() @MaxLength(200) title?: string;
  @IsOptional() @IsString() logoUrl?: string;
  @IsOptional() @IsArray() allowedChannels?: string[];
  @IsOptional() @IsArray() topics?: string[];
  @IsOptional() @IsIn(['FULL', 'UNSUBSCRIBE_ONLY']) mode?: 'FULL' | 'UNSUBSCRIBE_ONLY';
  @IsOptional() @IsString() customCss?: string;
  @IsOptional() @IsNumber() tokenTtlHours?: number;
}

class SetPreferenceDto {
  @IsString() channel!: string;
  @IsString() topic!: string;
  @IsIn(['OPTED_IN', 'OPTED_OUT']) status!: 'OPTED_IN' | 'OPTED_OUT';
}

// ---------- Operator-facing (JWT-guarded) --------------------------------

@ApiTags('preference-center')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/preference-center')
export class PreferenceCenterController {
  constructor(private readonly prefs: PreferenceCenterService) {}

  @Get('config')
  getConfig(@Param('tenantId') tenantId: string, @Param('projectId') projectId: string) {
    return this.prefs.getConfig(tenantId, projectId);
  }

  @Put('config')
  @ApiOperation({
    summary:
      'Create or update the hosted preference center configuration — title, ' +
      'channels, topics, mode, custom CSS. Upsert semantics; safe to call ' +
      'on first setup or whenever the tenant re-brands.',
  })
  upsertConfig(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: UpsertConfigDto,
  ) {
    return this.prefs.upsertConfig({ tenantId, projectId, ...dto });
  }
}

// ---------- Contact-facing (no auth — token-gated) -----------------------

@ApiTags('preference-center')
@Controller('prefs')
export class PreferenceCenterPublicController {
  constructor(private readonly prefs: PreferenceCenterService) {}

  @Get(':token')
  @ApiOperation({
    summary:
      'Resolve a preference-center token. Returns the config (title, allowed ' +
      'channels, topics) + the contact\'s current preferences. The token is ' +
      'embedded in every message footer by the messaging pipeline.',
  })
  resolve(@Param('token') token: string) {
    return this.prefs.resolveTokenPage(token);
  }

  @Post(':token/preferences')
  @HttpCode(204)
  @ApiOperation({
    summary:
      'Update one preference (channel + topic + OPTED_IN/OPTED_OUT). ' +
      'Called by the hosted page when the contact toggles a switch.',
  })
  async setPreference(
    @Req() req: Request,
    @Param('token') token: string,
    @Body() dto: SetPreferenceDto,
  ): Promise<void> {
    const claims = this.prefs.verifyToken(token);
    const ip = (req.headers['x-forwarded-for'] as string | undefined)?.split(',')[0]?.trim()
      ?? req.socket.remoteAddress;
    await this.prefs.setPreference({
      tenantId: claims.tenantId,
      contactId: claims.contactId,
      channel: dto.channel,
      topic: dto.topic,
      status: dto.status,
      source: 'preference_center',
      ipAddress: ip,
      userAgent: req.headers['user-agent'],
    });
  }

  @Post(':token/unsubscribe-all')
  @HttpCode(204)
  @ApiOperation({
    summary:
      'One-click unsubscribe from all channels. Sets a HARD_UNSUBSCRIBE ' +
      'wildcard — cannot be overridden by the tenant, only by the contact ' +
      're-opting-in through this same page.',
  })
  async unsubscribeAll(@Req() req: Request, @Param('token') token: string): Promise<void> {
    const claims = this.prefs.verifyToken(token);
    const ip = (req.headers['x-forwarded-for'] as string | undefined)?.split(',')[0]?.trim()
      ?? req.socket.remoteAddress;
    await this.prefs.unsubscribeAll({
      tenantId: claims.tenantId,
      projectId: claims.projectId,
      contactId: claims.contactId,
      ipAddress: ip,
      userAgent: req.headers['user-agent'],
    });
  }
}
