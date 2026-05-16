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
    const projRows = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM projects WHERE id = $1::uuid AND tenant_id = $2::uuid AND deleted_at IS NULL LIMIT 1`,
      projectId, tenantId,
    );
    if (!projRows[0]) throw new BadRequestException('project not found in tenant');
    const rows = await this.prisma.$queryRawUnsafe(
      `INSERT INTO knowledge_bases
         (tenant_id, project_id, name, description, embed_model, embed_dims, vector_store, status)
       VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, 'PROVISIONING')
       RETURNING *`,
      tenantId, projectId, dto.name, dto.description ?? null,
      dto.embedModel ?? 'bge-large-en-v1.5',
      dto.embedDims ?? 1024,
      dto.vectorStore ?? 'qdrant',
    );
    return (rows as unknown[])[0];
  }

  @Get()
  list(@Param('tenantId') tenantId: string, @Param('projectId') projectId: string) {
    return this.prisma.$queryRawUnsafe(
      `SELECT * FROM knowledge_bases
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid
       ORDER BY created_at DESC`,
      tenantId, projectId,
    );
  }

  @Get(':id')
  async get(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
  ) {
    const rows = await this.prisma.$queryRawUnsafe<unknown[]>(
      `SELECT kb.*, COALESCE(
         (SELECT jsonb_agg(to_jsonb(d) ORDER BY d.created_at DESC)
          FROM (SELECT * FROM knowledge_documents
                WHERE knowledge_base_id = kb.id
                ORDER BY created_at DESC LIMIT 100) d), '[]'::jsonb
       ) AS documents
       FROM knowledge_bases kb
       WHERE kb.id = $1::uuid AND kb.tenant_id = $2::uuid AND kb.project_id = $3::uuid LIMIT 1`,
      id, tenantId, projectId,
    );
    if (!rows[0]) throw new BadRequestException('knowledge base not found');
    return rows[0];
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
    const kbRows = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM knowledge_bases
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND project_id = $3::uuid LIMIT 1`,
      id, tenantId, projectId,
    );
    if (!kbRows[0]) throw new BadRequestException('knowledge base not found');
    if (!dto.uri && !dto.text) {
      throw new BadRequestException('either uri or text is required');
    }
    const docRows = await this.prisma.$queryRawUnsafe(
      `INSERT INTO knowledge_documents
         (knowledge_base_id, source, title, uri, content_type, byte_size, ingest_status, metadata_json)
       VALUES ($1::uuid, $2, $3, $4, $5, $6, 'PENDING', $7::jsonb)
       RETURNING *`,
      kbRows[0].id, dto.source, dto.title, dto.uri ?? null,
      dto.contentType ?? (dto.text ? 'text/plain' : null),
      dto.text ? Buffer.byteLength(dto.text, 'utf8') : null,
      dto.metadata ? JSON.stringify(dto.metadata) : null,
    );
    // Production enqueues to RabbitMQ `com0.kb.ingest`; AI plane consumes,
    // chunks, embeds, writes vectors to Qdrant, flips ingestStatus = READY.
    return (docRows as unknown[])[0];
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
    const kbRows = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM knowledge_bases
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND project_id = $3::uuid LIMIT 1`,
      id, tenantId, projectId,
    );
    if (!kbRows[0]) throw new BadRequestException('knowledge base not found');
    await this.prisma.$executeRawUnsafe(
      `DELETE FROM knowledge_documents WHERE id = $1::uuid AND knowledge_base_id = $2::uuid`,
      docId, kbRows[0].id,
    );
  }

  @Delete(':id')
  @HttpCode(204)
  @Audit('knowledge_base.delete', { resourceType: 'KnowledgeBase', resourceIdParam: 'id' })
  async remove(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
  ) {
    const kbRows = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM knowledge_bases
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND project_id = $3::uuid LIMIT 1`,
      id, tenantId, projectId,
    );
    if (!kbRows[0]) throw new BadRequestException('knowledge base not found');
    // Cascade deletes all knowledge_documents rows via FK; the AI plane has
    // its own cleanup hook that drops the Qdrant collection.
    await this.prisma.$executeRawUnsafe(
      `DELETE FROM knowledge_bases WHERE id = $1::uuid`,
      id,
    );
  }
}
