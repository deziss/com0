// Attachment endpoints — list per message, fetch one (with signed URL),
// presign an outbound upload.

import { Body, Controller, Get, Param, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { IsInt, IsOptional, IsString, MaxLength, Min } from 'class-validator';
import { AttachmentsService } from './attachments.service.js';

class PresignDto {
  @IsString() @MaxLength(200) contentType!: string;
  @IsInt() @Min(1) sizeBytes!: number;
  @IsOptional() @IsString() @MaxLength(200) filename?: string;
}

@ApiTags('attachments')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId')
export class AttachmentsController {
  constructor(private readonly attachments: AttachmentsService) {}

  @Get('messages/:messageId/attachments')
  @ApiOperation({
    summary:
      'List attachments on a message. Returns metadata + a 15-min signed download URL ' +
      'per attachment. Infected attachments return an empty downloadUrl.',
  })
  list(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('messageId') messageId: string,
  ) {
    return this.attachments.listForMessage(tenantId, projectId, messageId);
  }

  @Get('attachments/:attachmentId')
  @ApiOperation({ summary: 'Fetch a single attachment by id.' })
  get(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('attachmentId') attachmentId: string,
  ) {
    return this.attachments.get(tenantId, projectId, attachmentId);
  }

  @Post('attachments/presign')
  @ApiOperation({
    summary:
      'Presign an outbound attachment upload. Returns a PUT URL the SDK uses to push the ' +
      'media bytes straight to S3. After the upload, reference the returned attachmentId ' +
      'in the message send body.',
  })
  presign(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: PresignDto,
  ) {
    return this.attachments.presignUpload({ tenantId, projectId, ...dto });
  }
}
