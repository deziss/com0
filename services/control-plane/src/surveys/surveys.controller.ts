// Survey endpoints. Two surfaces: the operator API (auth-gated) and a
// public POST `/v1/surveys/respond` that the recipient hits from the
// link in their email/SMS.

import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { IsIn, IsInt, IsOptional, IsString, MaxLength, Min } from 'class-validator';
import { SurveysService, type SurveyKind, type TriggerEvent } from './surveys.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreateSurveyDto {
  @IsString() @MaxLength(120) name!: string;
  @IsIn(['CSAT', 'NPS', 'CES', 'CUSTOM']) kind!: SurveyKind;
  @IsOptional() @IsIn(['conversation.resolved', 'message.delivered', 'agent.run.completed', 'manual'])
  triggerEvent?: TriggerEvent;
  @IsOptional() @IsInt() @Min(0) cooldownDays?: number;
  @IsOptional() @IsString() pinnedChannel?: string;
  @IsOptional() @IsString() @MaxLength(2048) question?: string;
  @IsOptional() @IsString() @MaxLength(2048) followUp?: string;
}

class RespondDto {
  @IsString() token!: string;
  @IsInt() score!: number;
  @IsOptional() @IsString() @MaxLength(4000) comment?: string;
}

@ApiTags('surveys')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/surveys')
export class SurveysController {
  constructor(private readonly surveys: SurveysService) {}

  @Get()
  @ApiOperation({ summary: 'List surveys configured on this project.' })
  list(@Param('tenantId') tenantId: string, @Param('projectId') projectId: string) {
    return this.surveys.list(tenantId, projectId);
  }

  @Post()
  @Audit('survey.create', { resourceType: 'SurveyDefinition' })
  @ApiOperation({
    summary:
      'Create a survey. CSAT/NPS/CES come with sensible defaults; CUSTOM lets you write your ' +
      'own question + scale.',
  })
  create(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: CreateSurveyDto,
  ) {
    return this.surveys.create({ tenantId, projectId, ...dto });
  }

  @Get(':surveyId/rollup')
  @ApiOperation({
    summary:
      'Aggregate response stats for the dashboard tile — count, average, NPS-style score for ' +
      'NPS surveys, and a histogram for charting.',
  })
  rollup(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('surveyId') surveyId: string,
    @Query('days') days?: string,
  ) {
    return this.surveys.rollup(tenantId, projectId, surveyId, days ? Number(days) : 30);
  }
}

@ApiTags('surveys')
@Controller('surveys')
export class PublicSurveysController {
  constructor(private readonly surveys: SurveysService) {}

  @Post('respond')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Public endpoint — the recipient lands here from the survey link. Token is one-shot; ' +
      'a re-submit with the same score is idempotent.',
  })
  respond(@Body() dto: RespondDto) {
    return this.surveys.respond(dto.token, dto.score, dto.comment);
  }
}
