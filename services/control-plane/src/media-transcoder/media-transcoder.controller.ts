import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { IsInt, IsOptional, IsString, IsUUID, Min } from 'class-validator';
import type { Request } from 'express';
import { MediaTranscoderService } from './media-transcoder.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class EnqueueDto {
  @IsUUID() sourceItemId!: string;
  @IsString() specId!: string;
}

class CompleteDto {
  @IsUUID() derivedItemId!: string;
  @IsInt() @Min(0) durationMs!: number;
}

class FailDto {
  @IsString() error!: string;
}

@ApiTags('media-transcoder')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/media-transcoder')
export class MediaTranscoderController {
  constructor(private readonly transcoder: MediaTranscoderService) {}

  @Get('specs')
  @ApiOperation({
    summary:
      'List well-known transcode specs (whatsapp_template_image, mms_us_image, ' +
      'rcs_video, push_image, …). Each spec encodes the destination ' +
      'channel\'s media constraints; channels request transcodes by spec id.',
  })
  specs() {
    return this.transcoder.listSpecs();
  }

  @Post('jobs')
  @Audit('media_transcode.enqueue', { resourceType: 'MediaTranscodeJob' })
  enqueue(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Body() dto: EnqueueDto,
  ) {
    const user = req.user as { id: string };
    return this.transcoder.enqueue({
      tenantId,
      sourceItemId: dto.sourceItemId,
      specId: dto.specId,
      triggeredBy: user.id,
    });
  }

  @Get('jobs')
  recent(@Param('tenantId') tenantId: string, @Query('limit') limit?: string) {
    return this.transcoder.recentJobs({
      tenantId,
      limit: limit ? Number(limit) : undefined,
    });
  }

  @Get('jobs/:id')
  get(@Param('id') id: string) {
    return this.transcoder.findById(id);
  }

  @Get('sources/:sourceItemId/jobs')
  forSource(
    @Param('tenantId') tenantId: string,
    @Param('sourceItemId') sourceItemId: string,
  ) {
    return this.transcoder.listJobsForSource({ tenantId, sourceItemId });
  }

  @Post('jobs/:id/complete')
  complete(@Param('id') jobId: string, @Body() dto: CompleteDto) {
    return this.transcoder.complete({ jobId, ...dto });
  }

  @Post('jobs/:id/fail')
  fail(@Param('id') jobId: string, @Body() dto: FailDto) {
    return this.transcoder.fail({ jobId, error: dto.error });
  }
}
