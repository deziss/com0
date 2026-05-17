import {
  Controller, Get, Post, Patch, Delete, Body, Param, Query,
  UseGuards, HttpCode, HttpStatus,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { IsString, IsOptional, IsBoolean, IsUrl, IsIn, IsArray } from 'class-validator';
import { RcsService } from './rcs.service.js';

class CreateRcsAccountDto {
  @IsString() agentId!: string;
  @IsString() displayName!: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsUrl() logoUrl?: string;
  @IsOptional() @IsString() brandColor?: string;
  @IsOptional() @IsBoolean() smsFallbackEnabled?: boolean;
  @IsOptional() @IsString() smsFallbackSenderId?: string;
}

class UpdateRcsAccountDto {
  @IsOptional() @IsString() displayName?: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsUrl() logoUrl?: string;
  @IsOptional() @IsString() brandColor?: string;
  @IsOptional() @IsBoolean() smsFallbackEnabled?: boolean;
  @IsOptional() @IsString() smsFallbackSenderId?: string;
}

class CreateRichCardDto {
  @IsString() name!: string;
  @IsOptional() @IsIn(['STANDALONE', 'CAROUSEL']) cardType?: string;
  @IsOptional() @IsIn(['SMALL', 'MEDIUM']) cardWidth?: string;
  @IsOptional() @IsString() mediaUrl?: string;
  @IsOptional() @IsString() mediaType?: string;
  @IsOptional() @IsIn(['SHORT', 'MEDIUM', 'TALL']) mediaHeight?: string;
  @IsOptional() @IsString() title?: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsArray() suggestions?: any[];
  @IsOptional() @IsArray() carouselCards?: any[];
}

@UseGuards(AuthGuard('jwt'))
@Controller('projects/:projectId/rcs')
export class RcsController {
  constructor(private readonly svc: RcsService) {}

  @Get('accounts')
  listAccounts(@Param('projectId') projectId: string) {
    return this.svc.listAccounts(projectId);
  }

  @Get('accounts/:id')
  getAccount(@Param('id') id: string, @Param('projectId') projectId: string) {
    return this.svc.getAccount(id, projectId);
  }

  @Post('accounts')
  createAccount(
    @Param('projectId') projectId: string,
    @Body() body: CreateRcsAccountDto,
    @Query('tenantId') tenantId: string,
  ) {
    return this.svc.createAccount(projectId, tenantId, body);
  }

  @Patch('accounts/:id')
  updateAccount(
    @Param('id') id: string,
    @Param('projectId') projectId: string,
    @Body() body: UpdateRcsAccountDto,
  ) {
    return this.svc.updateAccount(id, projectId, body);
  }

  @Get('accounts/:accountId/cards')
  listRichCards(@Param('accountId') accountId: string) {
    return this.svc.listRichCards(accountId);
  }

  @Post('accounts/:accountId/cards')
  createRichCard(
    @Param('accountId') accountId: string,
    @Param('projectId') projectId: string,
    @Body() body: CreateRichCardDto,
  ) {
    return this.svc.createRichCard(accountId, projectId, body);
  }

  @Delete('accounts/:accountId/cards/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  deleteRichCard(@Param('id') id: string, @Param('accountId') accountId: string) {
    return this.svc.deleteRichCard(id, accountId);
  }

  @Get('capability')
  checkCapability(@Query('phone') phone: string) {
    return this.svc.checkCapability(phone);
  }

  @Get('stats')
  sendStats(
    @Param('projectId') projectId: string,
    @Query('from') from: string,
    @Query('to') to: string,
  ) {
    return this.svc.sendStats(projectId, new Date(from), new Date(to));
  }
}

@UseGuards(AuthGuard('jwt'))
@Controller('admin/rcs')
export class RcsAdminController {
  constructor(private readonly svc: RcsService) {}

  @Patch('accounts/:id/status')
  setStatus(@Param('id') id: string, @Body('status') status: string) {
    return this.svc.setAccountStatus(id, status);
  }
}

@Controller('internal/rcs')
export class RcsInternalController {
  constructor(private readonly svc: RcsService) {}

  @Post('sweep-capability-cache')
  @HttpCode(HttpStatus.OK)
  sweepCache() {
    return this.svc.sweepExpiredCapabilityCache();
  }
}
