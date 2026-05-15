// Knowledge bases — RAG store the agent runtime queries via the query_kb tool.
//
// The control plane only handles metadata + document ingest queueing; the
// actual chunk + embed + index work lives in the AI plane (see
// services/ai-agents/app/rag/). This controller exposes the CRUD that
// dashboards + SDKs need.

import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
  Min,
  Max,
} from 'class-validator';
import { PrismaService } from '../common/prisma.service.js';
import { Audit } from '../audit/audit.interceptor.js';

const SOURCES = [
  'UPLOAD',
  'URL',
  'NOTION',
  'CONFLUENCE',
  'GDRIVE',
  'SLACK_EXPORT',
  'S3',
  'WEBHOOK',
] as const;

class CreateKBDto {
  @IsString() @Matches(/^[A-Za-z0-9 _-]{2,80}$/) name!: string;
  @IsOptional() @IsString() @MaxLength(280) description?: string;
  @IsOptional() @IsString() embedModel?: string;
  @IsOptional() @IsInt() @Min(64) @Max(8192) embedDims?: number;
  @IsOptional() @IsString() vectorStore?: 'qdrant' | 'pgvector' | 'weaviate';
}

class IngestDocumentDto {
  @IsIn(SOURCES) source!: (typeof SOURCES)[number];
  @IsOptional() @IsString() title?: string;
  @IsOptional() @IsString() uri?: string;
  @IsOptional() @IsString() contentType?: string;
  @IsOptional() @IsString() text?: string;
  @IsOptional() @IsObject() metadata?: Record<string, unknown>;
}

@ApiTags('knowledge')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/knowledge-bases')
export class KnowledgeController {
  constructor(private readonly prisma: PrismaService) {}

  @Post()
  @Audit('knowledge_base.create', { resourceType: 'KnowledgeBase' })
  async create(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: CreateKBDto,
  ) {
    const project = await this.prisma.project.findFirst({
      where: { id: projectId, tenantId, deletedAt: null },
      select: { id: true },
    });
    if (!project) throw new BadRequestException('project not found in tenant');
    return this.prisma.knowledgeBase.create({
      data: {
        tenantId,
        projectId,
        name: dto.name,
        description: dto.description,
        embedModel: dto.embedModel ?? 'bge-large-en-v1.5',
        embedDims: dto.embedDims ?? 1024,
        vectorStore: dto.vectorStore ?? 'qdrant',
        status: 'PROVISIONING',
      },
    });
  }

  @Get()
  list(@Param('tenantId') tenantId: string, @Param('projectId') projectId: string) {
    return this.prisma.knowledgeBase.findMany({
      where: { tenantId, projectId },
      orderBy: { createdAt: 'desc' },
    });
  }

  @Get(':id')
  async get(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
  ) {
    const kb = await this.prisma.knowledgeBase.findFirst({
      where: { id, tenantId, projectId },
      include: {
        documents: { orderBy: { createdAt: 'desc' }, take: 100 },
      },
    });
    if (!kb) throw new BadRequestException('knowledge base not found');
    return kb;
  }

  @Post(':id/documents')
  @Audit('knowledge_base.ingest', { resourceType: 'KnowledgeDocument' })
  @ApiOperation({
    summary:
      'Queue a document for ingest. Chunking + embedding happens async in the AI plane; ' +
      'poll the document until ingestStatus is READY.',
  })
  async ingestDocument(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
    @Body() dto: IngestDocumentDto,
  ) {
    const kb = await this.prisma.knowledgeBase.findFirst({
      where: { id, tenantId, projectId },
    });
    if (!kb) throw new BadRequestException('knowledge base not found');
    if (!dto.uri && !dto.text) {
      throw new BadRequestException('either uri or text is required');
    }
    const doc = await this.prisma.knowledgeDocument.create({
      data: {
        knowledgeBaseId: kb.id,
        source: dto.source,
        title: dto.title,
        uri: dto.uri,
        contentType: dto.contentType ?? (dto.text ? 'text/plain' : null),
        byteSize: dto.text ? Buffer.byteLength(dto.text, 'utf8') : null,
        ingestStatus: 'PENDING',
        metadataJson: (dto.metadata ?? undefined) as any,
      },
    });
    // Production enqueues to RabbitMQ `com0.kb.ingest`; AI plane consumes,
    // chunks, embeds, writes vectors to Qdrant, flips ingestStatus = READY.
    // For the scaffold we just leave the row PENDING.
    return doc;
  }

  @Delete(':id/documents/:docId')
  @HttpCode(204)
  @Audit('knowledge_base.delete_document', {
    resourceType: 'KnowledgeDocument',
    resourceIdParam: 'docId',
  })
  async deleteDocument(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
    @Param('docId') docId: string,
  ) {
    const kb = await this.prisma.knowledgeBase.findFirst({
      where: { id, tenantId, projectId },
      select: { id: true },
    });
    if (!kb) throw new BadRequestException('knowledge base not found');
    await this.prisma.knowledgeDocument.deleteMany({
      where: { id: docId, knowledgeBaseId: kb.id },
    });
  }

  @Delete(':id')
  @HttpCode(204)
  @Audit('knowledge_base.delete', { resourceType: 'KnowledgeBase', resourceIdParam: 'id' })
  async remove(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
  ) {
    const kb = await this.prisma.knowledgeBase.findFirst({
      where: { id, tenantId, projectId },
    });
    if (!kb) throw new BadRequestException('knowledge base not found');
    // Cascade deletes all KnowledgeDocument rows; the AI plane has its own
    // cleanup hook that drops the Qdrant collection.
    await this.prisma.knowledgeBase.delete({ where: { id } });
  }
}
