import {
  Controller, Get, Post, Delete, Body, Param, Query,
  UseGuards, HttpCode, HttpStatus,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { IsString, IsOptional, IsIn, IsInt, Min, Max } from 'class-validator';
import { PushTokensService } from './push-tokens.service.js';

const PLATFORMS = ['FCM_ANDROID', 'FCM_WEB', 'APNS_IOS', 'APNS_MACOS', 'HMS', 'SAFARI', 'WEBPUSH'] as const;

class RegisterTokenDto {
  @IsIn(PLATFORMS) platform!: string;
  @IsString() token!: string;
  @IsString() appId!: string;
  @IsOptional() @IsString() contactId?: string;
  @IsOptional() @IsIn(['PRODUCTION', 'SANDBOX']) environment?: string;
  @IsOptional() @IsString() deviceId?: string;
  @IsOptional() @IsString() deviceName?: string;
  @IsOptional() @IsString() appVersion?: string;
  @IsOptional() @IsString() osVersion?: string;
  @IsOptional() @IsString() locale?: string;
  @IsOptional() @IsString() timezone?: string;
}

@UseGuards(AuthGuard('jwt'))
@Controller('projects/:projectId/push')
export class PushTokensController {
  constructor(private readonly svc: PushTokensService) {}

  @Get('credentials')
  listCredentials(@Param('projectId') projectId: string) {
    return this.svc.listCredentials(projectId);
  }

  @Delete('credentials/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  deactivateCredential(@Param('id') id: string, @Param('projectId') projectId: string) {
    return this.svc.deactivateCredential(id, projectId);
  }

  @Post('tokens')
  register(@Param('projectId') projectId: string, @Body() body: RegisterTokenDto) {
    return this.svc.registerToken(projectId, body);
  }

  @Delete('tokens/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  deregister(@Param('id') id: string, @Param('projectId') projectId: string) {
    return this.svc.deregisterToken(id, projectId);
  }

  @Get('tokens/contact/:contactId')
  listForContact(
    @Param('projectId') projectId: string,
    @Param('contactId') contactId: string,
  ) {
    return this.svc.listTokensForContact(projectId, contactId);
  }

  @Post('tokens/:id/topics/:topic')
  @HttpCode(HttpStatus.NO_CONTENT)
  subscribeTopic(
    @Param('projectId') projectId: string,
    @Param('id') tokenId: string,
    @Param('topic') topic: string,
  ) {
    return this.svc.subscribeTopic(projectId, tokenId, topic);
  }

  @Delete('tokens/:id/topics/:topic')
  @HttpCode(HttpStatus.NO_CONTENT)
  unsubscribeTopic(@Param('id') tokenId: string, @Param('topic') topic: string) {
    return this.svc.unsubscribeTopic(tokenId, topic);
  }

  @Get('topics/:topic/subscribers')
  listTopicSubscribers(
    @Param('projectId') projectId: string,
    @Param('topic') topic: string,
  ) {
    return this.svc.listTopicSubscribers(projectId, topic);
  }

  @Get('stats')
  tokenStats(@Param('projectId') projectId: string) {
    return this.svc.tokenStats(projectId);
  }
}

@Controller('internal/push')
export class PushTokensInternalController {
  constructor(private readonly svc: PushTokensService) {}

  @Post('tokens/unregistered')
  @HttpCode(HttpStatus.NO_CONTENT)
  markUnregistered(@Body('token') token: string, @Body('appId') appId: string) {
    return this.svc.markTokenUnregistered(token, appId);
  }

  @Post('sweep-inactive')
  @HttpCode(HttpStatus.OK)
  sweepInactive(@Query('days') days: string) {
    return this.svc.sweepInactiveTokens(days ? parseInt(days, 10) : 180);
  }
}
