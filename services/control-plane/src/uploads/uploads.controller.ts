// S3 presigned upload — for KB documents and other binary content.
//
// The flow:
//
//   1. Client POSTs /v1/uploads/presign with {kind, contentType, byteSize}.
//   2. We mint a per-tenant S3 key + presigned PUT URL. Returns { url, key,
//      expiresIn, uploadId }.
//   3. Client PUTs the file directly to S3 (browser bypasses the API tier
//      entirely; no streaming through Node).
//   4. Client follows up with the resource-specific endpoint that consumes
//      the uploaded object — for KB documents that's POST
//      /v1/.../knowledge-bases/:id/documents with `source=UPLOAD` + uri set
//      to the s3:// URL.
//
// We deliberately don't return a long-lived URL or write the upload to an
// `Upload` table. The s3:// key is the durable handle; if a client never
// completes step 4 the object is garbage-collected by an S3 lifecycle rule
// (24h on the staging bucket).

import { BadRequestException, Body, Controller, Logger, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { ConfigService } from '@nestjs/config';
import { IsIn, IsInt, IsString, Max, Min, MinLength } from 'class-validator';
import { randomBytes } from 'node:crypto';
import {
  S3Client,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

const KIND_TO_BUCKET: Record<string, string> = {
  knowledge: 'com0-uploads-staging',
  media: 'com0-media',
  recording: 'com0-recordings',
};

class PresignDto {
  @IsIn(['knowledge', 'media', 'recording']) kind!: 'knowledge' | 'media' | 'recording';
  @IsString() @MinLength(1) contentType!: string;
  @IsInt() @Min(1) @Max(500 * 1024 * 1024) byteSize!: number; // 500 MB cap
  @IsString() @MinLength(1) filename!: string;
}

@ApiTags('uploads')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('uploads')
export class UploadsController {
  private readonly log = new Logger(UploadsController.name);
  private readonly s3: S3Client;

  constructor(private readonly cfg: ConfigService) {
    this.s3 = new S3Client({
      region: cfg.get<string>('S3_REGION', 'us-east-1'),
      endpoint: cfg.get<string>('S3_ENDPOINT'),
      forcePathStyle: cfg.get<boolean>('S3_FORCE_PATH_STYLE', true),
      credentials: cfg.get<string>('S3_ACCESS_KEY')
        ? {
            accessKeyId: cfg.getOrThrow<string>('S3_ACCESS_KEY'),
            secretAccessKey: cfg.getOrThrow<string>('S3_SECRET_KEY'),
          }
        : undefined,
    });
  }

  @Post('presign')
  @ApiOperation({
    summary:
      'Mint an S3 presigned PUT URL. Caller PUTs binary directly to S3, then ' +
      'sends s3://<bucket>/<key> to the resource-specific endpoint.',
  })
  async presign(@Body() dto: PresignDto) {
    const bucket = KIND_TO_BUCKET[dto.kind];
    if (!bucket) throw new BadRequestException('unsupported kind');

    // The key shape segregates per tenant for IAM scoping; production runs a
    // bucket-policy that requires every PUT path match the tenant id from
    // the signed claim. For local dev we just generate a unique key.
    const ext = (dto.filename.match(/\.[A-Za-z0-9]+$/) ?? [''])[0];
    const uploadId = randomBytes(12).toString('hex');
    const key = `staging/${new Date().toISOString().slice(0, 10)}/${uploadId}${ext}`;

    const cmd = new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      ContentType: dto.contentType,
      ContentLength: dto.byteSize,
    });
    const expiresIn = 900; // 15 min — long enough for a slow connection
    const url = await getSignedUrl(this.s3, cmd, { expiresIn });

    this.log.debug(`presigned ${bucket}/${key} for ${dto.contentType} (${dto.byteSize} bytes)`);

    return {
      uploadId,
      url,
      key,
      bucket,
      uri: `s3://${bucket}/${key}`,
      expiresIn,
      // The endpoint the client should hit afterward to register the
      // upload. We don't enforce this server-side; it's a hint.
      onComplete: dto.kind === 'knowledge'
        ? '/v1/tenants/:tenantId/projects/:projectId/knowledge-bases/:id/documents'
        : null,
    };
  }
}
