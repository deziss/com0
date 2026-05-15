// Abuse-scanner endpoints. Two surfaces:
//
//   • /scan — operator-facing test endpoint. The dashboard's compose
//     page hits this on every keystroke (debounced) so the operator
//     sees their own message turn yellow/red before they hit send.
//
//   • /audit — list of recent FLAG/BLOCK events. Dashboard renders
//     this on the audit page so operators can review + override.

import { Body, Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { IsBoolean, IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { AbuseScannerService } from './abuse-scanner.service.js';
import { PrismaService } from '../common/prisma.service.js';

class ScanDto {
  @IsIn(['EMAIL', 'SMS', 'WHATSAPP', 'PUSH', 'VOICE']) channel!: string;
  @IsString() @MaxLength(60_000) body!: string;
  @IsOptional() @IsString() @MaxLength(500) subject?: string;
  @IsOptional() @IsString() senderIdentifier?: string;
  @IsOptional() @IsBoolean() callLLM?: boolean;
}

@ApiTags('abuse')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/abuse')
export class AbuseController {
  constructor(
    private readonly scanner: AbuseScannerService,
    private readonly prisma: PrismaService,
  ) {}

  @Post('scan')
  @ApiOperation({
    summary:
      'Test a draft message against the abuse-scanner rules. Returns the verdict + every hit ' +
      'with excerpt + severity. The compose page debounces this on each keystroke so the ' +
      'operator sees the verdict before hitting send.',
  })
  scan(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: ScanDto,
  ) {
    return this.scanner.scan({ tenantId, projectId, ...dto });
  }

  @Get('events')
  @ApiOperation({
    summary:
      'List recent FLAG/BLOCK events for the project. Backed by the audit log; rule ids let ' +
      'an operator pivot to the override page.',
  })
  async events(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Query('limit') limitRaw?: string,
  ) {
    const limit = Math.min(Math.max(Number(limitRaw ?? 100), 1), 500);
    type Row = {
      id: string;
      action: string;
      created_at: Date;
      metadata_json: Record<string, unknown>;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id, action, "createdAt" AS created_at, "metadataJson" AS metadata_json
       FROM audit_events
       WHERE "tenantId" = $1::uuid
         AND action IN ('abuse.flagged','abuse.blocked')
         AND ("metadataJson" ->> 'projectId') = $2
       ORDER BY "createdAt" DESC
       LIMIT $3`,
      tenantId,
      projectId,
      limit,
    );
    return rows.map((r) => ({
      id: r.id,
      action: r.action,
      createdAt: r.created_at.toISOString(),
      metadata: r.metadata_json,
    }));
  }
}
