"""Qdrant vector store wrapper.

The RAG pipeline used to inline pgvector calls all over the place; this
module isolates them behind a small interface so we can swap to Weaviate
or any other vector DB by writing a sibling module that exposes the same
four methods: ``ensure_collection``, ``upsert``, ``query``, ``delete_by_kb``.

Qdrant is plan §6 default. Each KnowledgeBase gets its own Qdrant
collection named ``com0_kb_<knowledge_base_id>`` so per-tenant deletion
is a single ``DELETE /collections/<name>`` call and there's no cross-KB
leakage at the vector layer.
"""
from __future__ import annotations

import logging
from dataclasses import dataclass
from typing import Any, Iterable, Sequence
from uuid import UUID

from qdrant_client import QdrantClient
from qdrant_client.http.exceptions import UnexpectedResponse
from qdrant_client.models import (
    Distance,
    Filter,
    FieldCondition,
    MatchValue,
    PointStruct,
    VectorParams,
)

log = logging.getLogger(__name__)


@dataclass
class Chunk:
    """One embedded chunk ready to upsert."""

    id: str
    knowledge_base_id: UUID
    document_id: UUID
    text: str
    vector: list[float]
    # Surfaced back to the LLM at retrieval time so it can cite sources.
    metadata: dict[str, Any]


@dataclass
class Hit:
    chunk_id: str
    document_id: UUID
    score: float
    text: str
    metadata: dict[str, Any]


class QdrantStore:
    """Thin wrapper around qdrant-client.

    The class is intentionally stateless beyond the client connection —
    every method takes the ``knowledge_base_id`` it's operating on. That
    way one process can serve every tenant without holding per-collection
    state in memory.
    """

    def __init__(self, url: str, api_key: str | None = None, default_vector_size: int = 1024) -> None:
        self._client = QdrantClient(url=url, api_key=api_key, timeout=30)
        self._default_size = default_vector_size

    def collection_name(self, kb_id: UUID) -> str:
        return f"com0_kb_{kb_id.hex}"

    def ensure_collection(self, kb_id: UUID, vector_size: int | None = None) -> None:
        """Idempotent: creates the collection if missing, no-op if present."""
        name = self.collection_name(kb_id)
        try:
            self._client.get_collection(name)
            return
        except (UnexpectedResponse, ValueError):
            pass
        self._client.create_collection(
            collection_name=name,
            vectors_config=VectorParams(
                size=vector_size or self._default_size,
                # Cosine is the right default for bge-large + most modern
                # encoders. Switch to dot-product per KB only when an
                # operator pins a non-normalised embedding model.
                distance=Distance.COSINE,
            ),
        )
        log.info("created qdrant collection", extra={"name": name})

    def upsert(self, kb_id: UUID, chunks: Iterable[Chunk]) -> int:
        """Batch upsert. Returns the count actually written."""
        points = [
            PointStruct(
                id=c.id,
                vector=c.vector,
                payload={
                    "document_id": str(c.document_id),
                    "text": c.text,
                    **(c.metadata or {}),
                },
            )
            for c in chunks
        ]
        if not points:
            return 0
        self._client.upsert(collection_name=self.collection_name(kb_id), points=points, wait=False)
        return len(points)

    def query(
        self,
        kb_id: UUID,
        vector: Sequence[float],
        *,
        limit: int = 10,
        # Source filter lets the agent restrict retrieval to one document
        # (e.g. "answer only from this contract"). Maps to a payload
        # equality match on ``document_id``.
        document_id: UUID | None = None,
        min_score: float = 0.0,
    ) -> list[Hit]:
        flt: Filter | None = None
        if document_id is not None:
            flt = Filter(
                must=[FieldCondition(key="document_id", match=MatchValue(value=str(document_id)))]
            )
        result = self._client.search(
            collection_name=self.collection_name(kb_id),
            query_vector=list(vector),
            limit=limit,
            query_filter=flt,
            score_threshold=min_score if min_score > 0 else None,
        )
        hits: list[Hit] = []
        for r in result:
            payload = r.payload or {}
            hits.append(
                Hit(
                    chunk_id=str(r.id),
                    document_id=UUID(payload["document_id"]) if "document_id" in payload else kb_id,
                    score=float(r.score),
                    text=str(payload.get("text", "")),
                    metadata={k: v for k, v in payload.items() if k not in ("text", "document_id")},
                )
            )
        return hits

    def delete_by_document(self, kb_id: UUID, document_id: UUID) -> None:
        self._client.delete(
            collection_name=self.collection_name(kb_id),
            points_selector=Filter(
                must=[FieldCondition(key="document_id", match=MatchValue(value=str(document_id)))]
            ),
        )

    def delete_collection(self, kb_id: UUID) -> None:
        """Tenant DSR-delete invariant: dropping the collection is one call."""
        try:
            self._client.delete_collection(self.collection_name(kb_id))
        except UnexpectedResponse as e:
            # 404 is fine — collection may have been swept already.
            if getattr(e, "status_code", 0) != 404:
                raise
