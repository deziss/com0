import {
  Controller, Get, Post, Patch, Delete, Body, Param, Query,
  UseGuards, HttpCode, HttpStatus,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { IsString, IsOptional, IsArray, IsInt, IsIn, Min } from 'class-validator';
import { SocialDmService } from './social-dm.service.js';

const PLATFORMS = ['INSTAGRAM', 'MESSENGER', 'TELEGRAM', 'LINE', 'X', 'DISCORD', 'SLACK_CONNECT'] as const;

class ConnectAccountDto {
  @IsIn(PLATFORMS) platform!: string;
  @IsString() displayName!: string;
  @IsString() platformAccountId!: string;
  @IsOptional() @IsArray() scopes?: string[];
}

class UpsertRoutingRuleDto {
  @IsOptional() @IsInt() @Min(0) priority?: number;
  @IsOptional() @IsArray() matchKeywords?: string[];
  @IsOptional() @IsArray() matchUserTags?: string[];
  @IsOptional() @IsString() defaultAssigneeId?: string;
  @IsOptional() @IsString() autoReplyTemplateId?: string;
  @IsOptional() @IsString() conversationTag?: string;
}

@UseGuards(AuthGuard('jwt'))
@Controller('projects/:projectId/social-dm')
export class SocialDmController {
  constructor(private readonly svc: SocialDmService) {}

  @Get('accounts')
  listAccounts(@Param('projectId') projectId: string) {
    return this.svc.listAccounts(projectId);
  }

  @Get('accounts/:id')
  getAccount(@Param('id') id: string, @Param('projectId') projectId: string) {
    return this.svc.getAccount(id, projectId);
  }

  @Post('accounts')
  connect(@Param('projectId') projectId: string, @Body() body: ConnectAccountDto) {
    return this.svc.connectAccount(projectId, body);
  }

  @Patch('accounts/:id/disconnect')
  disconnect(@Param('id') id: string, @Param('projectId') projectId: string) {
    return this.svc.disconnectAccount(id, projectId);
  }

  @Get('accounts/:accountId/routing-rules')
  listRules(@Param('accountId') accountId: string) {
    return this.svc.listRoutingRules(accountId);
  }

  @Post('accounts/:accountId/routing-rules')
  createRule(
    @Param('accountId') accountId: string,
    @Body() body: UpsertRoutingRuleDto,
  ) {
    return this.svc.upsertRoutingRule(accountId, body);
  }

  @Patch('accounts/:accountId/routing-rules/:id')
  updateRule(
    @Param('accountId') accountId: string,
    @Param('id') id: string,
    @Body() body: UpsertRoutingRuleDto,
  ) {
    return this.svc.upsertRoutingRule(accountId, { ...body, id });
  }

  @Delete('accounts/:accountId/routing-rules/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  deleteRule(@Param('id') id: string, @Param('accountId') accountId: string) {
    return this.svc.deleteRoutingRule(id, accountId);
  }
}

@Controller('internal/social-dm')
export class SocialDmInternalController {
  constructor(private readonly svc: SocialDmService) {}

  @Post('sweep-expiring-tokens')
  @HttpCode(HttpStatus.OK)
  sweepExpiring() {
    return this.svc.sweepExpiringTokens();
  }

  @Post('accounts/:id/quota/increment')
  @HttpCode(HttpStatus.OK)
  incrementQuota(@Param('id') accountId: string) {
    return this.svc.incrementSendQuota(accountId);
  }

  @Post('sender-profiles')
  @HttpCode(HttpStatus.OK)
  upsertProfile(
    @Body('accountId') accountId: string,
    @Body() body: {
      accountId: string; platformUserId: string; displayName?: string;
      username?: string; avatarUrl?: string; followerCount?: number;
      contactId?: string; metadataJson?: Record<string, any>;
    },
  ) {
    return this.svc.upsertSenderProfile(accountId, body);
  }
}
