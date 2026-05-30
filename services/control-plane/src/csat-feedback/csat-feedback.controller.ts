import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  Min,
} from 'class-validator';
import {
  CsatFeedbackService,
  type CsatKind,
  type SubmittedVia,
} from './csat-feedback.service.js';

class SubmitDto {
  @IsUUID() conversationId!: string;
  @IsOptional() @IsUUID() agentId?: string;
  @IsString() channel!: string;
  @IsIn(['CSAT', 'NPS']) kind!: CsatKind;
  @IsInt() @Min(0) @Max(10) score!: number;
  @IsOptional() @IsString() comment?: string;
  @IsIn(['EMAIL', 'SMS', 'IN_APP', 'VOICE_DTMF']) submittedVia!: SubmittedVia;
  @IsOptional() @IsInt() @Min(0) responseSeconds?: number;
}

@ApiTags('csat-feedback')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/csat')
export class CsatFeedbackController {
  constructor(private readonly csat: CsatFeedbackService) {}

  @Post('responses')
  @ApiOperation({
    summary:
      'Submit a CSAT (1..5) or NPS (0..10) response. One row per ' +
      '(conversation, kind) — duplicates return 409.',
  })
  submit(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: SubmitDto,
  ) {
    return this.csat.submit({ tenantId, projectId, ...dto });
  }

  @Get('trend')
  trend(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Query('days') days?: string,
    @Query('agentId') agentId?: string,
  ) {
    return this.csat.tenantTrend({
      tenantId,
      projectId,
      days: days ? Number(days) : 30,
      agentId,
    });
  }

  @Get('agent-leaderboard')
  agentLeaderboard(@Param('tenantId') tenantId: string, @Query('days') days?: string) {
    return this.csat.agentLeaderboard(tenantId, days ? Number(days) : 30);
  }

  @Get('recent-comments')
  recentComments(@Param('tenantId') tenantId: string, @Query('limit') limit?: string) {
    return this.csat.recentComments({ tenantId, limit: limit ? Number(limit) : undefined });
  }
}
