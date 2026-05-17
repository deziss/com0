import {
  Controller, Get, Post, Patch, Delete, Body, Param, Query,
  UseGuards, HttpCode, HttpStatus,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { IsString, IsOptional, IsIn, IsInt, IsArray, Min, Max } from 'class-validator';
import { AgentAvailabilityService } from './agent-availability.service.js';

const STATUSES = ['ONLINE', 'BUSY', 'AWAY', 'OFFLINE', 'DO_NOT_DISTURB'] as const;

class SetStatusDto {
  @IsIn(STATUSES) status!: string;
  @IsOptional() @IsString() statusMessage?: string;
  @IsOptional() @IsArray() channelMask?: string[];
  @IsOptional() @IsInt() @Min(1) maxConcurrent?: number;
}

class UpsertSkillDto {
  @IsString() skill!: string;
  @IsInt() @Min(1) @Max(5) level!: number;
}

class AssignDto {
  @IsString() conversationId!: string;
  @IsString() agentId!: string;
  @IsOptional() @IsString() assignedBy?: string;
  @IsOptional() @IsString() channel?: string;
}

@UseGuards(AuthGuard('jwt'))
@Controller('projects/:projectId/agents')
export class AgentAvailabilityController {
  constructor(private readonly svc: AgentAvailabilityService) {}

  @Get('online')
  listOnline(@Param('projectId') projectId: string, @Query('channel') channel?: string) {
    return this.svc.listOnlineAgents(projectId, channel);
  }

  @Get('stats')
  stats(@Param('projectId') projectId: string) {
    return this.svc.availabilityStats(projectId);
  }

  @Get(':agentId/status')
  getStatus(@Param('agentId') agentId: string) {
    return this.svc.getStatus(agentId);
  }

  @Patch(':agentId/status')
  setStatus(
    @Param('agentId') agentId: string,
    @Param('projectId') projectId: string,
    @Body() body: SetStatusDto,
  ) {
    return this.svc.setStatus(agentId, projectId, body);
  }

  @Post(':agentId/heartbeat')
  @HttpCode(HttpStatus.NO_CONTENT)
  heartbeat(@Param('agentId') agentId: string) {
    return this.svc.heartbeat(agentId);
  }

  @Get(':agentId/skills')
  listSkills(@Param('agentId') agentId: string, @Param('projectId') projectId: string) {
    return this.svc.listSkills(agentId, projectId);
  }

  @Post(':agentId/skills')
  upsertSkill(
    @Param('agentId') agentId: string,
    @Param('projectId') projectId: string,
    @Body() body: UpsertSkillDto,
  ) {
    return this.svc.upsertSkill(agentId, projectId, body.skill, body.level);
  }

  @Delete(':agentId/skills/:skill')
  @HttpCode(HttpStatus.NO_CONTENT)
  removeSkill(
    @Param('agentId') agentId: string,
    @Param('projectId') projectId: string,
    @Param('skill') skill: string,
  ) {
    return this.svc.removeSkill(agentId, projectId, skill);
  }
}

@UseGuards(AuthGuard('jwt'))
@Controller('projects/:projectId/conversation-assignments')
export class ConversationAssignmentController {
  constructor(private readonly svc: AgentAvailabilityService) {}

  @Get(':conversationId')
  getAssignment(@Param('conversationId') conversationId: string) {
    return this.svc.getAssignment(conversationId);
  }

  @Post()
  assign(@Param('projectId') projectId: string, @Body() body: AssignDto) {
    return this.svc.assign(projectId, body);
  }

  @Patch(':conversationId/unassign')
  unassign(
    @Param('conversationId') conversationId: string,
    @Body('reason') reason?: string,
  ) {
    return this.svc.unassign(conversationId, reason);
  }
}

@Controller('internal/agent-availability')
export class AgentAvailabilityInternalController {
  constructor(private readonly svc: AgentAvailabilityService) {}

  @Post('sweep-stale')
  @HttpCode(HttpStatus.OK)
  sweepStale(@Query('minutes') minutes?: string) {
    return this.svc.sweepStaleAgents(minutes ? parseInt(minutes, 10) : 5);
  }
}
