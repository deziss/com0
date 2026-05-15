// Suppression list — every project's "do not contact" registry.
//
// Auto-populated paths (production):
//
//   - Email bounces / complaints → inbound-event-consumer inserts a
//     suppression entry with reason=BOUNCE / COMPLAINT.
//   - SMS STOP / UNSUB / opt-out keywords → same path, reason=OPT_OUT.
//   - Customer-driven additions via this controller (manual block).
//
// Every dispatcher consults this table before sending. The check runs once
// per send (Redis-cached) so a 50ms Postgres query doesn't sit in every hot
// path.

import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { PrismaService } from '../common/prisma.service.js';
import type { ChannelKind as PrismaChannelKind } from '@com0/prisma';

const CHANNELS = ['EMAIL', 'SMS', 'WHATSAPP', 'PUSH', 'VOICE'] as const;
const REASONS = ['MANUAL', 'OPT_OUT', 'BOUNCE', 'COMPLAINT', 'INVALID', 'COMPLIANCE'] as const;

class AddSuppressionDto {
  @IsIn(CHANNELS) channel!: (typeof CHANNELS)[number];
  @IsString() @MaxLength(320) identifier!: string;
  @IsString() @IsIn(REASONS) reason!: (typeof REASONS)[number];
  @IsOptional() @IsString() @MaxLength(280) note?: string;
}

@ApiTags('suppression')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/suppression')
export class SuppressionController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  list(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Query('channel') channel?: string,
    @Query('q') search?: string,
    @Query('limit') limitRaw?: string,
  ) {
    const limit = Math.min(Math.max(Number(limitRaw ?? 100), 1), 500);
    return this.prisma.suppressionEntry.findMany({
      where: {
        tenantId,
        projectId,
        ...(channel && (CHANNELS as readonly string[]).includes(channel)
          ? { channel: channel as PrismaChannelKind }
          : {}),
        ...(search ? { identifier: { contains: search, mode: 'insensitive' } } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
  }

  @Post()
  @ApiOperation({ summary: 'Manually add a suppression entry. Idempotent on (channel, identifier).' })
  add(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: AddSuppressionDto,
  ) {
    return this.prisma.suppressionEntry.upsert({
      where: {
        projectId_channel_identifier: {
          projectId,
          channel: dto.channel as PrismaChannelKind,
          identifier: dto.identifier,
        },
      },
      update: {
        reason: dto.reason,
        metadataJson: dto.note ? { note: dto.note } : undefined,
      },
      create: {
        tenantId,
        projectId,
        channel: dto.channel as PrismaChannelKind,
        identifier: dto.identifier,
        reason: dto.reason,
        metadataJson: dto.note ? { note: dto.note } : undefined,
      },
    });
  }

  @Delete(':id')
  @HttpCode(204)
  @ApiOperation({
    summary:
      'Remove a suppression entry (e.g. customer re-opted-in). Audit-logged in production.',
  })
  async remove(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
  ) {
    await this.prisma.suppressionEntry.deleteMany({
      where: { id, tenantId, projectId },
    });
  }
}
