// Slack destination endpoints.

import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import { SlackBridgeService, type SlackTopic } from './slack-bridge.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreateDto {
  @IsString() @MaxLength(120) name!: string;
  @IsString() webhookUrl!: string;
  @IsOptional() @IsString() @MaxLength(40) channelHint?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(40) @IsString({ each: true })
  topics?: SlackTopic[];
}

class UpdateDto {
  @IsOptional() @IsString() @MaxLength(120) name?: string;
  @IsOptional() @IsString() @MaxLength(40) channelHint?: string | null;
  @IsOptional() @IsArray() @ArrayMaxSize(40) @IsString({ each: true })
  topics?: SlackTopic[];
  @IsOptional() @IsBoolean() enabled?: boolean;
}

@ApiTags('slack')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/slack-destinations')
export class SlackController {
  constructor(private readonly slack: SlackBridgeService) {}

  @Get()
  @ApiOperation({ summary: 'List Slack destinations and their health.' })
  list(@Param('tenantId') tenantId: string) {
    return this.slack.list(tenantId);
  }

  @Post()
  @Audit('slack.create_destination', { resourceType: 'SlackDestination' })
  @ApiOperation({
    summary:
      'Add a Slack incoming-webhook destination. The webhook URL is encrypted under the tenant ' +
      'DEK before persistence; only the bridge worker ever sees the plaintext.',
  })
  create(@Param('tenantId') tenantId: string, @Body() dto: CreateDto) {
    return this.slack.create({ tenantId, ...dto });
  }

  @Patch(':id')
  @Audit('slack.update_destination', { resourceType: 'SlackDestination' })
  update(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: UpdateDto,
  ) {
    return this.slack.update(tenantId, id, dto);
  }

  @Delete(':id')
  @HttpCode(204)
  @Audit('slack.delete_destination', { resourceType: 'SlackDestination' })
  async remove(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    await this.slack.remove(tenantId, id);
  }

  @Post(':id/test')
  @ApiOperation({
    summary:
      'Send a test message to this destination. The dashboard exposes this as a "Test" button ' +
      'so operators can confirm the webhook works without waiting for a real event.',
  })
  test(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.slack.testDelivery(tenantId, id);
  }
}
