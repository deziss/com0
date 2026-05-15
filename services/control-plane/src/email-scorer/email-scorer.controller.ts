import { Body, Controller, Param, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { IsOptional, IsString, MaxLength } from 'class-validator';
import { EmailScorerService } from './email-scorer.service.js';

class ScoreDto {
  @IsString() @MaxLength(998) subject!: string;
  @IsOptional() @IsString() @MaxLength(2_000_000) bodyHtml?: string;
  @IsOptional() @IsString() @MaxLength(2_000_000) bodyText?: string;
}

@ApiTags('email-scorer')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/email-scorer')
export class EmailScorerController {
  constructor(private readonly scorer: EmailScorerService) {}

  @Post('score')
  @ApiOperation({
    summary:
      'Score an email draft for deliverability — subject + body heuristics. Returns 0..100 ' +
      'plus a list of explainable findings the dashboard renders inline so the operator ' +
      'sees exactly why the score moved.',
  })
  score(@Body() dto: ScoreDto) {
    return this.scorer.score(dto);
  }
}
