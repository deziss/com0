import { Body, Controller, Param, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { InboundClassifierService } from './inbound-classifier.service.js';

class ClassifyDto {
  @IsIn(['EMAIL', 'SMS', 'WHATSAPP', 'PUSH', 'VOICE', 'RCS']) channel!: string;
  @IsString() @MaxLength(320) fromIdentifier!: string;
  @IsString() @MaxLength(320) toIdentifier!: string;
  @IsOptional() @IsString() @MaxLength(500) subject?: string;
  @IsOptional() @IsString() @MaxLength(60_000) body?: string;
}

@ApiTags('inbound-classifier')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/inbound-classifier')
export class InboundClassifierController {
  constructor(private readonly classifier: InboundClassifierService) {}

  @Post('classify')
  @ApiOperation({
    summary:
      'Classify an inbound message — content heuristics + sender frequency + sender ' +
      'reputation. Returns a 0..1 score, a verdict (INBOX / SUSPICIOUS / SPAM / ABUSE), ' +
      'and a `routeToSpamInbox` flag the inbound dispatcher honors to bypass conversation ' +
      'creation entirely.',
  })
  classify(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: ClassifyDto,
  ) {
    return this.classifier.classify({
      tenantId,
      projectId,
      channel: dto.channel as 'EMAIL' | 'SMS' | 'WHATSAPP' | 'PUSH' | 'VOICE' | 'RCS',
      fromIdentifier: dto.fromIdentifier,
      toIdentifier: dto.toIdentifier,
      subject: dto.subject,
      body: dto.body,
    });
  }
}
