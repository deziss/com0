import {
  Controller, Get, Post, Patch, Delete, Body, Param, Query,
  UseGuards, HttpCode, HttpStatus,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import {
  IsString, IsOptional, IsBoolean, IsInt, IsIn, IsArray, Min,
} from 'class-validator';
import { NotificationCascadeService } from './notification-cascade.service.js';

const CHANNELS = ['EMAIL', 'SMS', 'WHATSAPP', 'PUSH', 'IN_APP', 'RCS', 'VOICE'] as const;

class CreateRuleSetDto {
  @IsString() name!: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsBoolean() isDefault?: boolean;
}

class UpdateRuleSetDto {
  @IsOptional() @IsString() name?: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsBoolean() isDefault?: boolean;
  @IsOptional() @IsBoolean() isActive?: boolean;
}

class AddStepDto {
  @IsInt() @Min(0) stepOrder!: number;
  @IsIn(CHANNELS) channel!: string;
  @IsOptional() @IsString() templateId?: string;
  @IsOptional() @IsInt() @Min(0) delaySeconds?: number;
  @IsOptional() @IsBoolean() stopOnRead?: boolean;
  @IsOptional() @IsBoolean() stopOnDelivered?: boolean;
  @IsOptional() conditionJson?: Record<string, any>;
}

class UpsertPreferenceDto {
  @IsIn(CHANNELS) channel!: string;
  @IsBoolean() optIn!: boolean;
  @IsOptional() @IsString() quietHoursStart?: string;
  @IsOptional() @IsString() quietHoursEnd?: string;
  @IsOptional() @IsInt() @Min(0) frequencyCapPerDay?: number;
}

@UseGuards(AuthGuard('jwt'))
@Controller('projects/:projectId/notification-cascades')
export class NotificationCascadeController {
  constructor(private readonly svc: NotificationCascadeService) {}

  @Get()
  list(@Param('projectId') projectId: string) {
    return this.svc.listRuleSets(projectId);
  }

  @Get(':id')
  get(@Param('id') id: string, @Param('projectId') projectId: string) {
    return this.svc.getRuleSet(id, projectId);
  }

  @Post()
  create(@Param('projectId') projectId: string, @Body() body: CreateRuleSetDto) {
    return this.svc.createRuleSet(projectId, body);
  }

  @Patch(':id')
  update(
    @Param('id') id: string,
    @Param('projectId') projectId: string,
    @Body() body: UpdateRuleSetDto,
  ) {
    return this.svc.updateRuleSet(id, projectId, body);
  }

  @Post(':id/steps')
  addStep(
    @Param('id') ruleSetId: string,
    @Param('projectId') projectId: string,
    @Body() body: AddStepDto,
  ) {
    return this.svc.addStep(ruleSetId, projectId, body);
  }

  @Delete(':id/steps/:stepId')
  @HttpCode(HttpStatus.NO_CONTENT)
  removeStep(@Param('stepId') stepId: string, @Param('id') ruleSetId: string) {
    return this.svc.removeStep(stepId, ruleSetId);
  }

  @Get('stats')
  stats(
    @Param('projectId') projectId: string,
    @Query('from') from: string,
    @Query('to') to: string,
  ) {
    return this.svc.executionStats(projectId, new Date(from), new Date(to));
  }
}

@UseGuards(AuthGuard('jwt'))
@Controller('projects/:projectId/contacts/:contactId/notification-preferences')
export class NotificationPreferencesController {
  constructor(private readonly svc: NotificationCascadeService) {}

  @Get()
  get(@Param('projectId') projectId: string, @Param('contactId') contactId: string) {
    return this.svc.getPreferences(projectId, contactId);
  }

  @Post()
  upsert(
    @Param('projectId') projectId: string,
    @Param('contactId') contactId: string,
    @Body() body: UpsertPreferenceDto,
  ) {
    return this.svc.upsertPreference(projectId, contactId, body);
  }
}

@Controller('internal/notification-cascades')
export class NotificationCascadeInternalController {
  constructor(private readonly svc: NotificationCascadeService) {}

  @Post('executions')
  @HttpCode(HttpStatus.CREATED)
  start(@Body() body: {
    projectId: string; ruleSetId: string; contactId: string;
    triggerEvent: string; payloadJson?: Record<string, any>;
  }) {
    return this.svc.startExecution(body.projectId, body);
  }

  @Patch('executions/:id/complete')
  complete(@Param('id') id: string, @Body('stoppedReason') reason?: string) {
    return this.svc.completeExecution(id, reason);
  }

  @Post('executions/:id/steps')
  @HttpCode(HttpStatus.NO_CONTENT)
  recordStep(
    @Param('id') executionId: string,
    @Body() body: {
      stepId: string; channel: string; status: string;
      messageId?: string; skipReason?: string;
    },
  ) {
    return this.svc.recordStepExecution(executionId, body);
  }
}
