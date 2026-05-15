import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  Min,
} from 'class-validator';
import type { Request } from 'express';
import { AgentCapacityService, type AvailabilityState } from './capacity.service.js';

class SetAvailabilityDto {
  @IsIn(['ONLINE', 'AWAY', 'BUSY', 'OFFLINE']) state!: AvailabilityState;
  @IsOptional() @IsInt() @Min(0) @Max(200) maxConcurrent?: number;
  @IsOptional() @IsArray() @ArrayMaxSize(40) @IsString({ each: true }) skills?: string[];
}

@ApiTags('agent-capacity')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/agent-capacity')
export class AgentCapacityController {
  constructor(private readonly capacity: AgentCapacityService) {}

  @Get()
  @ApiOperation({
    summary:
      'List every agent on this project with their availability + open-conversation count + ' +
      'remaining capacity. Backs the operator inbox sidebar.',
  })
  list(@Param('tenantId') tenantId: string, @Param('projectId') projectId: string) {
    return this.capacity.list(tenantId, projectId);
  }

  @Post('me/availability')
  @ApiOperation({
    summary:
      'Set my availability. The dashboard\'s presence pill calls this on flip; the realtime hub ' +
      'calls /heartbeat every 25s while my tab is open to keep ONLINE warm.',
  })
  setMine(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: SetAvailabilityDto,
  ) {
    const user = req.user as { id: string };
    return this.capacity.setAvailability({ userId: user.id, tenantId, projectId, ...dto });
  }

  @Post('me/heartbeat')
  @HttpCode(204)
  @ApiOperation({ summary: 'Refresh my heartbeat. Stale heartbeats auto-flip ONLINE → OFFLINE after 90 s.' })
  async heartbeat(@Req() req: Request) {
    const user = req.user as { id: string };
    await this.capacity.heartbeat(user.id);
  }
}
