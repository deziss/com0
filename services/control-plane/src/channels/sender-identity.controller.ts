import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsOptional,
  IsString,
  Length,
  MinLength,
} from 'class-validator';
import { SenderIdentityService } from './sender-identity.service.js';
import { PrismaService } from '../common/prisma.service.js';
import type { ChannelKind as PrismaChannelKind } from '@com0/prisma';
import type { SenderKind } from './sender-identity.service.js';

const CHANNELS = [
  'EMAIL', 'SMS', 'WHATSAPP', 'RCS', 'VOICE', 'PUSH', 'IN_APP',
  'INSTAGRAM', 'MESSENGER', 'TELEGRAM', 'LINE', 'X_DM', 'DISCORD', 'SLACK_DM',
] as const;

const SENDER_KINDS = [
  'PHONE_LONG_CODE', 'PHONE_SHORT_CODE', 'PHONE_TOLL_FREE',
  'ALPHANUMERIC_SENDER_ID', 'EMAIL_DOMAIN', 'EMAIL_ADDRESS',
  'WHATSAPP_BUSINESS_NUMBER', 'RCS_AGENT',
  'PUSH_BUNDLE_IOS', 'PUSH_PROJECT_ANDROID', 'SOCIAL_ACCOUNT',
] as const;

class CreateSenderDto {
  @IsIn(CHANNELS) channel!: PrismaChannelKind;
  @IsIn(SENDER_KINDS) kind!: SenderKind;
  @IsString() @MinLength(1) identifier!: string;
  @IsOptional() @IsString() displayName?: string;
  @IsOptional() @IsString() @Length(2, 2) countryCode?: string;
  @IsOptional() @IsArray() @IsString({ each: true }) @ArrayMaxSize(8) capabilities?: string[];
  @IsOptional() @IsString() throughputTier?: string;
}

class UpdateSenderDto {
  @IsOptional() @IsString() displayName?: string;
  @IsOptional() @IsArray() @IsString({ each: true }) capabilities?: string[];
  @IsOptional() @IsString() throughputTier?: string;
  @IsOptional() @IsIn(['PENDING', 'VERIFYING', 'VERIFIED', 'ACTIVE', 'SUSPENDED'])
  status?: 'PENDING' | 'VERIFYING' | 'VERIFIED' | 'ACTIVE' | 'SUSPENDED';
}

@ApiTags('senders')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/senders')
export class SenderIdentityController {
  constructor(
    private readonly senders: SenderIdentityService,
    private readonly prisma: PrismaService,
  ) {}

  @Post()
  @ApiOperation({ summary: 'Register a sender identity for a channel.' })
  async create(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: CreateSenderDto,
  ) {
    const rows = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM projects
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND deleted_at IS NULL LIMIT 1`,
      projectId, tenantId,
    );
    if (!rows[0]) throw new BadRequestException('project not found in tenant');
    return this.senders.create({
      ...dto,
      displayName: dto.displayName ?? dto.identifier,
      address: dto.identifier,
      tenantId,
      projectId,
    });
  }

  @Get()
  list(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Query('channel') channel?: string,
  ) {
    return this.senders.list(
      tenantId,
      projectId,
      channel ? (channel as PrismaChannelKind) : undefined,
    );
  }

  @Get(':id')
  get(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
  ) {
    return this.senders.get(tenantId, projectId, id);
  }

  @Patch(':id')
  update(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
    @Body() dto: UpdateSenderDto,
  ) {
    return this.senders.update(tenantId, projectId, id, dto);
  }

  @Post(':id/verify')
  @ApiOperation({ summary: 'Mark sender VERIFIED — placeholder for upstream verification.' })
  verify(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
  ) {
    return this.senders.markVerified(tenantId, projectId, id);
  }

  @Delete(':id')
  @HttpCode(204)
  async remove(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
  ) {
    await this.senders.delete(tenantId, projectId, id);
  }
}
