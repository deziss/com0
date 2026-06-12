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
    const params: unknown[] = [tenantId, projectId];
    const where: string[] = ['tenant_id = $1::uuid', 'project_id = $2::uuid'];
    if (channel && (CHANNELS as readonly string[]).includes(channel)) {
      params.push(channel);
      where.push(`channel::text = $${params.length}`);
    }
    if (search) {
      params.push(`%${search}%`);
      where.push(`identifier ILIKE $${params.length}`);
    }
    params.push(limit);
    return this.prisma.$queryRawUnsafe(
      `SELECT * FROM suppression_entries
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid
       ${where.length > 2 ? ' AND ' + where.slice(2).join(' AND ') : ''}
       ORDER BY created_at DESC
       ${'LIMIT $' + params.length}`,
      ...params,
    );
  }

  @Post()
  @ApiOperation({ summary: 'Manually add a suppression entry. Idempotent on (channel, identifier).' })
  add(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: AddSuppressionDto,
  ) {
    return this.prisma.$queryRawUnsafe(
      `INSERT INTO suppression_entries
         (tenant_id, project_id, channel, identifier, reason, metadata_json)
       VALUES ($1::uuid, $2::uuid, $3::"ChannelKind", $4, $5, $6::jsonb)
       ON CONFLICT (project_id, channel, identifier)
       DO UPDATE SET
         reason = EXCLUDED.reason,
         metadata_json = EXCLUDED.metadata_json,
         created_at = now()
       RETURNING *`,
      tenantId,
      projectId,
      dto.channel,
      dto.identifier,
      dto.reason,
      dto.note ? JSON.stringify({ note: dto.note }) : null,
    );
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
    await this.prisma.$executeRawUnsafe(
      `DELETE FROM suppression_entries
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND project_id = $3::uuid`,
      id, tenantId, projectId,
    );
  }
}
