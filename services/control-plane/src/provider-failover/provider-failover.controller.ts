import {
  Controller, Get, Post, Delete, Body, Param, Query,
  UseGuards, HttpCode, HttpStatus,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { IsString, IsOptional, IsBoolean, IsInt, IsIn, Min } from 'class-validator';
import { ProviderFailoverService } from './provider-failover.service.js';

const CHANNELS = ['EMAIL', 'SMS', 'WHATSAPP', 'VOICE', 'PUSH', 'RCS'] as const;

class CreateChainDto {
  @IsIn(CHANNELS) channel!: string;
  @IsString() name!: string;
  @IsOptional() @IsBoolean() isDefault?: boolean;
}

class AddSlotDto {
  @IsInt() @Min(0) slotOrder!: number;
  @IsString() provider!: string;
  @IsOptional() @IsInt() @Min(1) weight?: number;
  @IsOptional() @IsString() destinationFilter?: string;
  @IsOptional() @IsInt() maxRps?: number;
}

@UseGuards(AuthGuard('jwt'))
@Controller('projects/:projectId/provider-routing')
export class ProviderFailoverController {
  constructor(private readonly svc: ProviderFailoverService) {}

  @Get('chains')
  listChains(@Param('projectId') projectId: string, @Query('channel') channel?: string) {
    return this.svc.listChains(projectId, channel);
  }

  @Get('chains/:id')
  getChain(@Param('id') id: string, @Param('projectId') projectId: string) {
    return this.svc.getChain(id, projectId);
  }

  @Post('chains')
  createChain(@Param('projectId') projectId: string, @Body() body: CreateChainDto) {
    return this.svc.createChain(projectId, body);
  }

  @Post('chains/:id/slots')
  addSlot(
    @Param('id') chainId: string,
    @Param('projectId') projectId: string,
    @Body() body: AddSlotDto,
  ) {
    return this.svc.addSlot(chainId, projectId, body);
  }

  @Delete('chains/:chainId/slots/:slotId')
  @HttpCode(HttpStatus.NO_CONTENT)
  removeSlot(@Param('slotId') slotId: string, @Param('chainId') chainId: string) {
    return this.svc.removeSlot(slotId, chainId);
  }

  @Get('circuit-breakers')
  listOpenCircuits(@Param('projectId') projectId: string) {
    return this.svc.listOpenCircuits(projectId);
  }

  @Post('circuit-breakers/:provider/:channel/reset')
  @HttpCode(HttpStatus.NO_CONTENT)
  resetCircuit(
    @Param('provider') provider: string,
    @Param('channel') channel: string,
    @Param('projectId') projectId: string,
  ) {
    return this.svc.manualReset(provider, channel, projectId);
  }

  @Get('switch-stats')
  switchStats(
    @Param('projectId') projectId: string,
    @Query('from') from: string,
    @Query('to') to: string,
  ) {
    return this.svc.switchStats(projectId, new Date(from), new Date(to));
  }
}

@Controller('internal/provider-routing')
export class ProviderFailoverInternalController {
  constructor(private readonly svc: ProviderFailoverService) {}

  @Post('circuit-breakers/success')
  @HttpCode(HttpStatus.NO_CONTENT)
  success(@Body() body: { provider: string; channel: string; projectId: string }) {
    return this.svc.recordSuccess(body.provider, body.channel, body.projectId);
  }

  @Post('circuit-breakers/failure')
  failure(@Body() body: { provider: string; channel: string; projectId: string }) {
    return this.svc.recordFailure(body.provider, body.channel, body.projectId);
  }

  @Post('circuit-breakers/probe')
  @HttpCode(HttpStatus.NO_CONTENT)
  probe(@Body() body: { provider: string; channel: string; projectId: string }) {
    return this.svc.halfOpenIfReady(body.provider, body.channel, body.projectId);
  }

  @Post('switch-events')
  @HttpCode(HttpStatus.NO_CONTENT)
  logSwitch(@Body() body: {
    projectId: string; channel: string; fromProvider?: string;
    toProvider: string; reason: string; messageId?: string; slotOrder?: number;
  }) {
    return this.svc.logSwitch(body.projectId, body);
  }
}
