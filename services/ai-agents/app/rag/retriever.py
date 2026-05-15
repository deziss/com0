"""RAG retriever — hybrid (vector + BM25) with optional reranker.

Vector search via Qdrant (or pgvector). BM25 over a metadata-indexed
OpenSearch shard. Reranker is bge-reranker-large by default; switchable to
Cohere Rerank when API key is configured.
"""
from __future__ import annotations

import structlog

log = structlog.get_logger()


class Retriever:
    async def retrieve(
        self, *, kb_id: str, query: str, top_k: int = 5, rerank: bool = True
    ) -> list[dict]:
        log.info("rag retrieve", kb=kb_id, query=query[:60], k=top_k, rerank=rerank)
        # TODO: embed → qdrant search → BM25 fuse → bge-reranker → top_k.
        return []
