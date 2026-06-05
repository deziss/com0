import { Body, Controller, Headers, Param, Post, Req, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiOperation, ApiTags, ApiSecurity } from '@nestjs/swagger';
import {
  IsEnum,
  IsObject,
  IsOptional,
  IsString,
  IsISO8601,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import type { Request } from 'express';
import type { ChannelKind } from '@com0/prisma';
import { MessageService } from './message.service.js';
import type { ApiKeyPrincipal } from '../auth/api-key.service.js';

const CHANNELS = [
  'EMAIL', 'SMS', 'WHATSAPP', 'RCS', 'VOICE', 'PUSH', 'IN_APP',
  'INSTAGRAM', 'MESSENGER', 'TELEGRAM', 'LINE', 'X_DM', 'DISCORD', 'SLACK_DM',
] as const;

export class SendMessageDto {
  @IsEnum(CHANNELS) channel!: ChannelKind;
  @IsString() to!: string;
  @IsOptional() @IsString() from?: string;
  @IsOptional() @IsString() templateId?: string;
  @IsOptional() @IsObject() templateVariables?: Record<string, unknown>;
  @IsOptional() @IsObject() body?: Record<string, unknown>;
  @IsOptional() @IsISO8601() scheduledFor?: string;
  @IsOptional() @IsString() contactId?: string;
  @IsOptional() @IsObject() metadata?: Record<string, unknown>;
}

export class BatchSendDto {
  @ValidateNested({ each: true }) @Type(() => SendMessageDto) messages!: SendMessageDto[];
}

@ApiTags('messaging')
@ApiSecurity('apikey')
@UseGuards(AuthGuard('apikey'))
@Controller('messages')
export class MessageController {
  constructor(private readonly messages: MessageService) {}

  @Post()
  @ApiOperation({ summary: 'Queue a single outbound message on any channel.' })
  send(
    @Req() req: Request,
    @Body() dto: SendMessageDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    const principal = req.user as ApiKeyPrincipal;
    if (!principal.projectId) {
      throw new Error('this endpoint requires a project-scoped API key');
    }
    return this.messages.enqueue({
      tenantId: principal.tenantId,
      projectId: principal.projectId,
      channel: dto.channel,
      to: dto.to,
      from: dto.from,
      templateId: dto.templateId,
      templateVariables: dto.templateVariables,
      body: dto.body,
      scheduledFor: dto.scheduledFor ? new Date(dto.scheduledFor) : undefined,
      idempotencyKey,
      contactId: dto.contactId,
      metadata: dto.metadata,
    });
  }

  @Post('batch')
  @ApiOperation({ summary: 'Queue a batch of up to 10 000 messages in one request.' })
  async batch(@Req() req: Request, @Body() dto: BatchSendDto) {
    const principal = req.user as ApiKeyPrincipal;
    if (!principal.projectId) throw new Error('project-scoped API key required');
    const results: Array<{ ok: boolean; id?: string; error?: string }> = [];
    for (const m of dto.messages) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const created = await this.messages.enqueue({
          tenantId: principal.tenantId,
          projectId: principal.projectId,
          channel: m.channel,
          to: m.to,
          from: m.from,
          templateId: m.templateId,
          templateVariables: m.templateVariables,
          body: m.body,
          scheduledFor: m.scheduledFor ? new Date(m.scheduledFor) : undefined,
          contactId: m.contactId,
          metadata: m.metadata,
        });
        results.push({ ok: true, id: created.id });
      } catch (e) {
        results.push({ ok: false, error: (e as Error).message });
      }
    }
    return { count: results.length, results };
  }
}
