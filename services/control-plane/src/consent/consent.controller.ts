import {
  Controller, Get, Post, Body, Param, Query,
  UseGuards, HttpCode, HttpStatus,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { IsString, IsOptional, IsIn, IsBoolean, IsDateString } from 'class-validator';
import { ConsentService } from './consent.service.js';

class CreateDefinitionDto {
  @IsString() name!: string;
  @IsString() channel!: string;
  @IsIn(['MARKETING','TRANSACTIONAL','SERVICE','RESEARCH']) purpose!: string;
  @IsString() description!: string;
  @IsOptional() @IsIn(['CONSENT','LEGITIMATE_INTEREST','CONTRACT','LEGAL_OBLIGATION']) legalBasis?: string;
  @IsOptional() @IsString() locale?: string;
}

class RecordConsentDto {
  @IsString() definitionId!: string;
  @IsIn(['GRANT','REVOKE','WITHDRAW','EXPIRE']) action!: 'GRANT' | 'REVOKE' | 'WITHDRAW' | 'EXPIRE';
  @IsOptional() @IsString() channel?: string;
  @IsOptional() @IsString() captureUrl?: string;
  @IsOptional() @IsString() formId?: string;
  @IsOptional() @IsDateString() occurredAt?: string;
  @IsOptional() @IsDateString() expiresAt?: string;
}

@UseGuards(AuthGuard('jwt'))
@Controller('projects/:projectId/consent-definitions')
export class ConsentDefinitionController {
  constructor(private readonly svc: ConsentService) {}

  @Get()
  list(@Param('projectId') projectId: string) {
    return this.svc.listDefinitions(projectId);
  }

  @Post()
  create(@Param('projectId') projectId: string, @Body() body: CreateDefinitionDto) {
    return this.svc.createDefinition(projectId, body);
  }
}

@UseGuards(AuthGuard('jwt'))
@Controller('projects/:projectId/contacts/:contactId/consent')
export class ConsentRecordController {
  constructor(private readonly svc: ConsentService) {}

  @Get()
  all(@Param('projectId') projectId: string, @Param('contactId') contactId: string) {
    return this.svc.getAllConsents(projectId, contactId);
  }

  @Get('history')
  history(
    @Param('projectId') projectId: string,
    @Param('contactId') contactId: string,
    @Query('definitionId') definitionId?: string,
  ) {
    return this.svc.getHistory(projectId, contactId, definitionId);
  }

  @Post()
  record(
    @Param('projectId') projectId: string,
    @Param('contactId') contactId: string,
    @Body() body: RecordConsentDto,
  ) {
    return this.svc.record(projectId, contactId, {
      ...body,
      occurredAt: body.occurredAt ? new Date(body.occurredAt) : undefined,
      expiresAt:  body.expiresAt  ? new Date(body.expiresAt)  : undefined,
    });
  }

  @Post('revoke-all')
  @HttpCode(HttpStatus.OK)
  revokeAll(@Param('projectId') projectId: string, @Param('contactId') contactId: string) {
    return this.svc.revokeAll(projectId, contactId);
  }

  @Get('check/:definitionId')
  check(
    @Param('projectId') projectId: string,
    @Param('contactId') contactId: string,
    @Param('definitionId') definitionId: string,
  ) {
    return this.svc.hasConsent(projectId, contactId, definitionId).then(c => ({ hasConsent: c }));
  }
}

@Controller('internal/consent')
export class ConsentInternalController {
  constructor(private readonly svc: ConsentService) {}

  @Post('sweep-expired')
  @HttpCode(HttpStatus.OK)
  sweepExpired() {
    return this.svc.sweepExpiredConsents();
  }

  @Post('check')
  @HttpCode(HttpStatus.OK)
  checkByName(@Body() body: { projectId: string; contactId: string; definitionName: string }) {
    return this.svc.hasConsentByName(body.projectId, body.contactId, body.definitionName)
      .then(hasConsent => ({ hasConsent }));
  }
}
