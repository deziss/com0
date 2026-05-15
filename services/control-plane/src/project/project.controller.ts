import { Body, Controller, Get, Param, Post, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { ProjectService } from './project.service.js';

class CreateProjectDto {
  @IsString() @MinLength(2) @MaxLength(60) name!: string;
  @IsString() @Matches(/^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/) slug!: string;
  @IsOptional() @IsIn(['DEVELOPMENT', 'STAGING', 'PRODUCTION']) env?: 'DEVELOPMENT' | 'STAGING' | 'PRODUCTION';
}

@ApiTags('projects')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects')
export class ProjectController {
  constructor(private readonly projects: ProjectService) {}

  @Post()
  create(@Param('tenantId') tenantId: string, @Body() dto: CreateProjectDto) {
    return this.projects.create(tenantId, dto);
  }

  @Get()
  list(@Param('tenantId') tenantId: string) {
    return this.projects.list(tenantId);
  }

  @Get(':id')
  get(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.projects.get(tenantId, id);
  }
}
