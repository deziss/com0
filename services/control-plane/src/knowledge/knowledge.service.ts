import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';
import { Audit } from '../audit/audit.interceptor.js';

interface KBRow {
  id: string;
  tenant_id: string;
  project_id: string;
  name: string;
  description: string | null;
  embed_model: string;
  embed_dims: number;
  vector_store: string;
  status: string;
  doc_count: number;
  chunk_count: number;
  last_ingest_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

interface DocRow {
  id: string;
  knowledge_base_id: string;
  source: string;
  title: string | null;
  uri: string | null;
  content_type: string | null;
  byte_size: bigint | null;
  ingest_status: string;
  chunk_count: number;
  error_message: string | null;
  metadata_json: unknown;
  ingested_at: Date | null;
  created_at: Date;
}

@Injectable()
export class KnowledgeService {
  constructor(private readonly prisma: PrismaService) {}

  async create(
    tenantId: string,
    projectId: string,
    dto: {
      name: string;
      description?: string;
      embedModel?: string;
      embedDims?: number;
      vectorStore?: string;
    },
  ) {
    const [row] = await this.prisma.$queryRawUnsafe<KBRow[]>(
      `INSERT INTO knowledge_bases
         (tenant_id, project_id, name, description, embed_model, embed_dims, vector_store)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       RETURNING *`,
      tenantId,
      projectId,
      dto.name,
      dto.description ?? null,
      dto.embedModel ?? 'bge-large-en-v1.5',
      dto.embedDims ?? 1024,
      dto.vectorStore ?? 'qdrant',
    );
    return row;
  }

  list(tenantId: string, projectId: string) {
    return this.prisma.$queryRawUnsafe<KBRow[]>(
      `SELECT * FROM knowledge_bases
       WHERE tenant_id = $1 AND project_id = $2 AND deleted_at IS NULL
       ORDER BY created_at DESC`,
      tenantId,
      projectId,
    );
  }

  async get(tenantId: string, projectId: string, id: string) {
    const [kb] = await this.prisma.$queryRawUnsafe<KBRow[]>(
      `SELECT * FROM knowledge_bases
       WHERE id = $1 AND tenant_id = $2 AND project_id = $3 AND deleted_at IS NULL`,
      id,
      tenantId,
      projectId,
    );
    if (!kb) throw new BadRequestException('knowledge base not found');
    const docs = await this.prisma.$queryRawUnsafe<DocRow[]>(
      `SELECT * FROM knowledge_documents
       WHERE knowledge_base_id = $1 AND ingest_status != 'DELETED'
       ORDER BY created_at DESC
       LIMIT 100`,
      id,
    );
    return { ...kb, documents: docs };
  }

  @Audit('knowledge_base.status_update', { resourceType: 'KnowledgeBase', resourceIdParam: 'id' })
  async updateStatus(
    id: string,
    status: 'PROVISIONING' | 'READY' | 'ERROR' | 'DELETING',
    chunkCount?: number,
  ) {
    const [row] = await this.prisma.$queryRawUnsafe<KBRow[]>(
      `UPDATE knowledge_bases
       SET status = $2,
           chunk_count = COALESCE($3, chunk_count),
           updated_at  = now()
       WHERE id = $1 AND deleted_at IS NULL
       RETURNING *`,
      id,
      status,
      chunkCount ?? null,
    );
    if (!row) throw new BadRequestException('knowledge base not found');
    return row;
  }

  async ingestDocument(
    tenantId: string,
    projectId: string,
    kbId: string,
    dto: {
      source: string;
      title?: string;
      uri?: string;
      contentType?: string;
      text?: string;
      metadata?: Record<string, unknown>;
    },
  ) {
    // Verify KB belongs to this tenant/project
    const [kb] = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM knowledge_bases
       WHERE id = $1 AND tenant_id = $2 AND project_id = $3 AND deleted_at IS NULL`,
      kbId,
      tenantId,
      projectId,
    );
    if (!kb) throw new BadRequestException('knowledge base not found');
    if (!dto.uri && !dto.text) {
      throw new BadRequestException('either uri or text is required');
    }

    const byteSize = dto.text ? Buffer.byteLength(dto.text, 'utf8') : null;
    const [doc] = await this.prisma.$queryRawUnsafe<DocRow[]>(
      `INSERT INTO knowledge_documents
         (knowledge_base_id, source, title, uri, content_type, byte_size, metadata_json)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       RETURNING *`,
      kbId,
      dto.source,
      dto.title ?? null,
      dto.uri ?? null,
      dto.contentType ?? (dto.text ? 'text/plain' : null),
      byteSize,
      dto.metadata ? JSON.stringify(dto.metadata) : null,
    );

    // Bump doc_count on parent KB
    await this.prisma.$executeRawUnsafe(
      `UPDATE knowledge_bases SET doc_count = doc_count + 1, updated_at = now()
       WHERE id = $1`,
      kbId,
    );

    return doc;
  }

  async updateDocumentStatus(
    docId: string,
    status: 'PENDING' | 'PROCESSING' | 'READY' | 'ERROR' | 'DELETED',
    opts: { chunkCount?: number; errorMessage?: string } = {},
  ) {
    const [doc] = await this.prisma.$queryRawUnsafe<DocRow[]>(
      `UPDATE knowledge_documents
       SET ingest_status = $2,
           chunk_count   = COALESCE($3, chunk_count),
           error_message = COALESCE($4, error_message),
           ingested_at   = CASE WHEN $2 = 'READY' THEN now() ELSE ingested_at END,
           updated_at    = now()
       WHERE id = $1
       RETURNING *`,
      docId,
      status,
      opts.chunkCount ?? null,
      opts.errorMessage ?? null,
    );
    if (!doc) throw new BadRequestException('document not found');

    // When ready: bump KB chunk_count + update last_ingest_at
    if (status === 'READY' && opts.chunkCount) {
      await this.prisma.$executeRawUnsafe(
        `UPDATE knowledge_bases
         SET chunk_count   = chunk_count + $2,
             last_ingest_at = now(),
             updated_at    = now()
         WHERE id = $1`,
        doc.knowledge_base_id,
        opts.chunkCount,
      );
    }
    return doc;
  }

  listDocuments(
    kbId: string,
    opts: { limit?: number; cursor?: string } = {},
  ) {
    const limit = Math.min(opts.limit ?? 50, 200);
    if (opts.cursor) {
      return this.prisma.$queryRawUnsafe<DocRow[]>(
        `SELECT * FROM knowledge_documents
         WHERE knowledge_base_id = $1
           AND ingest_status != 'DELETED'
           AND created_at < (SELECT created_at FROM knowledge_documents WHERE id = $2)
         ORDER BY created_at DESC
         LIMIT $3`,
        kbId,
        opts.cursor,
        limit,
      );
    }
    return this.prisma.$queryRawUnsafe<DocRow[]>(
      `SELECT * FROM knowledge_documents
       WHERE knowledge_base_id = $1 AND ingest_status != 'DELETED'
       ORDER BY created_at DESC
       LIMIT $2`,
      kbId,
      limit,
    );
  }

  @Audit('knowledge_base.delete_document', { resourceType: 'KnowledgeDocument', resourceIdParam: 'docId' })
  async deleteDocument(kbId: string, docId: string) {
    await this.prisma.$executeRawUnsafe(
      `UPDATE knowledge_documents
       SET ingest_status = 'DELETED', updated_at = now()
       WHERE id = $1 AND knowledge_base_id = $2`,
      docId,
      kbId,
    );
    await this.prisma.$executeRawUnsafe(
      `UPDATE knowledge_bases
       SET doc_count = GREATEST(0, doc_count - 1), updated_at = now()
       WHERE id = $1`,
      kbId,
    );
  }

  @Audit('knowledge_base.delete', { resourceType: 'KnowledgeBase', resourceIdParam: 'id' })
  async delete(tenantId: string, projectId: string, id: string) {
    const [kb] = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `UPDATE knowledge_bases
       SET status = 'DELETING', deleted_at = now(), updated_at = now()
       WHERE id = $1 AND tenant_id = $2 AND project_id = $3 AND deleted_at IS NULL
       RETURNING id`,
      id,
      tenantId,
      projectId,
    );
    if (!kb) throw new BadRequestException('knowledge base not found');
  }

  logSearch(
    kbId: string,
    query: string,
    opts: { topK?: number; resultCount?: number; latencyMs?: number; callerType?: string },
  ) {
    return this.prisma.$executeRawUnsafe(
      `INSERT INTO knowledge_search_logs
         (knowledge_base_id, query_text, top_k, result_count, latency_ms, caller_type)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      kbId,
      query,
      opts.topK ?? 5,
      opts.resultCount ?? 0,
      opts.latencyMs ?? null,
      opts.callerType ?? null,
    );
  }

  async searchStats(tenantId: string, projectId: string, kbId: string) {
    const [row] = await this.prisma.$queryRawUnsafe<
      Array<{ total_queries: bigint; avg_results: number; avg_latency_ms: number; last_searched_at: Date | null }>
    >(
      `SELECT COUNT(*)::bigint AS total_queries,
              AVG(result_count)::float AS avg_results,
              AVG(latency_ms)::float   AS avg_latency_ms,
              MAX(searched_at)         AS last_searched_at
       FROM   knowledge_search_logs ksl
       JOIN   knowledge_bases kb ON kb.id = ksl.knowledge_base_id
       WHERE  ksl.knowledge_base_id = $1
         AND  kb.tenant_id  = $2
         AND  kb.project_id = $3`,
      kbId,
      tenantId,
      projectId,
    );
    return {
      totalQueries: Number(row?.total_queries ?? 0),
      avgResults: row?.avg_results ?? 0,
      avgLatencyMs: row?.avg_latency_ms ?? null,
      lastSearchedAt: row?.last_searched_at ?? null,
    };
  }
}
