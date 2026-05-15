"""KB ingest worker.

Drains `com0.kb.ingest` from RabbitMQ. Each message references a
KnowledgeDocument row that's been queued by the control plane. Per
document we:

    1. Fetch the bytes (S3 / URL / inline text from the row).
    2. Parse to plain text — pdf via pypdf, html via BeautifulSoup, md/text passthrough.
    3. Chunk by token count (tiktoken, target ~512, overlap 64).
    4. Embed each chunk with the KB's configured model (bge / openai).
    5. Upsert chunks to Qdrant under collection `kb_<knowledgeBaseId>`.
    6. Flip KnowledgeDocument.ingestStatus = READY + chunkCount.

The worker is idempotent: chunk ids are deterministic
sha256(documentId || chunkIndex), so a re-run after a crash overwrites
the same vectors instead of duplicating.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import os
from collections.abc import Iterable
from dataclasses import dataclass
from typing import Any

import aio_pika
import asyncpg
import httpx
import structlog
import tiktoken
from qdrant_client import AsyncQdrantClient
from qdrant_client.http.models import Distance, PointStruct, VectorParams

from app.core.config import settings

log = structlog.get_logger()


@dataclass
class Document:
    id: str
    knowledge_base_id: str
    source: str
    title: str | None
    uri: str | None
    metadata: dict[str, Any]
    raw_text: str | None    # filled when the row has no uri (inline text)


@dataclass
class KnowledgeBase:
    id: str
    project_id: str
    embed_model: str
    embed_dims: int


# ----- Embedding clients -----------------------------------------------------


async def embed_chunks(model: str, chunks: list[str]) -> list[list[float]]:
    """Embed a batch. We special-case OpenAI; everything else is treated as
    a Hugging Face / local model and dispatched through sentence-transformers
    in a thread (it's CPU-bound and the SDK is sync)."""
    if model.startswith("openai:") or model.startswith("text-embedding-"):
        from openai import AsyncOpenAI

        cli = AsyncOpenAI(api_key=settings.openai_api_key)
        m = model.split(":", 1)[-1] if ":" in model else model
        resp = await cli.embeddings.create(model=m, input=chunks)
        return [d.embedding for d in resp.data]

    # Local / Hugging Face model: sentence-transformers off-thread.
    from sentence_transformers import SentenceTransformer

    def _run() -> list[list[float]]:
        st = SentenceTransformer(model)
        return [list(map(float, v)) for v in st.encode(chunks, normalize_embeddings=True)]

    return await asyncio.to_thread(_run)


# ----- Parsers ---------------------------------------------------------------


async def fetch_and_parse(doc: Document) -> str:
    """Pull the document bytes + parse into plain text."""
    if doc.raw_text is not None:
        return doc.raw_text
    if doc.uri is None:
        raise ValueError("document has neither raw_text nor uri")

    if doc.uri.startswith("s3://"):
        return await _fetch_s3(doc.uri)
    if doc.uri.startswith("http://") or doc.uri.startswith("https://"):
        return await _fetch_http(doc.uri)
    raise ValueError(f"unsupported uri scheme: {doc.uri}")


async def _fetch_s3(uri: str) -> str:
    """s3://<bucket>/<key> via aiobotocore. We treat the response as utf-8 by
    default; PDF parsing slots in here once we wire pypdf."""
    import aioboto3

    bucket, _, key = uri.removeprefix("s3://").partition("/")
    session = aioboto3.Session()
    async with session.client(
        "s3",
        endpoint_url=os.environ.get("S3_ENDPOINT"),
        region_name=os.environ.get("S3_REGION", "us-east-1"),
        aws_access_key_id=os.environ.get("S3_ACCESS_KEY"),
        aws_secret_access_key=os.environ.get("S3_SECRET_KEY"),
    ) as s3:
        resp = await s3.get_object(Bucket=bucket, Key=key)
        body = await resp["Body"].read()

    if key.endswith(".pdf"):
        return _parse_pdf(body)
    if key.endswith(".html") or key.endswith(".htm"):
        return _parse_html(body)
    return body.decode("utf-8", errors="replace")


async def _fetch_http(uri: str) -> str:
    async with httpx.AsyncClient(timeout=60) as cli:
        r = await cli.get(uri)
        r.raise_for_status()
        ct = r.headers.get("content-type", "").split(";")[0].strip()
        if ct == "application/pdf" or uri.endswith(".pdf"):
            return _parse_pdf(r.content)
        if ct.startswith("text/html"):
            return _parse_html(r.content)
        return r.text


def _parse_pdf(b: bytes) -> str:
    from io import BytesIO

    from pypdf import PdfReader

    reader = PdfReader(BytesIO(b))
    return "\n\n".join((p.extract_text() or "") for p in reader.pages)


def _parse_html(b: bytes | str) -> str:
    from bs4 import BeautifulSoup

    soup = BeautifulSoup(b, "html.parser")
    for s in soup(["script", "style", "noscript"]):
        s.decompose()
    return soup.get_text("\n", strip=True)


# ----- Chunking --------------------------------------------------------------


def chunk_text(text: str, *, target_tokens: int = 512, overlap: int = 64) -> list[str]:
    """Token-aware chunking. Picks tiktoken's cl100k_base — close enough for
    every embedding model we care about; production swaps to the model's
    native tokenizer when accuracy matters."""
    enc = tiktoken.get_encoding("cl100k_base")
    tokens = enc.encode(text, disallowed_special=())
    if not tokens:
        return []
    out: list[str] = []
    step = target_tokens - overlap
    for start in range(0, len(tokens), step):
        end = min(start + target_tokens, len(tokens))
        out.append(enc.decode(tokens[start:end]))
        if end == len(tokens):
            break
    return out


# ----- Postgres + Qdrant -----------------------------------------------------


async def load_document(pool: asyncpg.Pool, doc_id: str) -> tuple[Document, KnowledgeBase] | None:
    row = await pool.fetchrow(
        """
        SELECT d.id, d.knowledge_base_id, d.source::text AS source,
               d.title, d.uri, d.metadata_json,
               kb.id AS kb_id, kb.project_id, kb.embed_model, kb.embed_dims
        FROM   knowledge_documents d
        JOIN   knowledge_bases kb ON kb.id = d.knowledge_base_id
        WHERE  d.id = $1
        """,
        doc_id,
    )
    if row is None:
        return None
    inline_text: str | None = None
    if row["uri"] is None and row["metadata_json"]:
        m = row["metadata_json"]
        if isinstance(m, str):
            m = json.loads(m)
        inline_text = m.get("text") if isinstance(m, dict) else None
    doc = Document(
        id=str(row["id"]),
        knowledge_base_id=str(row["knowledge_base_id"]),
        source=row["source"],
        title=row["title"],
        uri=row["uri"],
        metadata=_load_jsonb(row["metadata_json"]),
        raw_text=inline_text,
    )
    kb = KnowledgeBase(
        id=str(row["kb_id"]),
        project_id=str(row["project_id"]),
        embed_model=row["embed_model"],
        embed_dims=int(row["embed_dims"]),
    )
    return doc, kb


async def ensure_collection(qdrant: AsyncQdrantClient, kb: KnowledgeBase) -> None:
    name = f"kb_{kb.id}"
    try:
        await qdrant.get_collection(name)
        return
    except Exception:
        pass
    await qdrant.create_collection(
        collection_name=name,
        vectors_config=VectorParams(size=kb.embed_dims, distance=Distance.COSINE),
    )


async def upsert_chunks(
    qdrant: AsyncQdrantClient,
    kb: KnowledgeBase,
    doc: Document,
    chunks: list[str],
    vectors: list[list[float]],
) -> None:
    points: list[PointStruct] = []
    for i, (chunk, vec) in enumerate(zip(chunks, vectors, strict=True)):
        chunk_id = hashlib.sha256(f"{doc.id}:{i}".encode()).hexdigest()
        points.append(
            PointStruct(
                id=chunk_id,
                vector=vec,
                payload={
                    "documentId": doc.id,
                    "knowledgeBaseId": doc.knowledge_base_id,
                    "title": doc.title,
                    "uri": doc.uri,
                    "chunkIndex": i,
                    "text": chunk,
                    **(doc.metadata or {}),
                },
            )
        )
    await qdrant.upsert(collection_name=f"kb_{kb.id}", points=points)


async def mark_ready(pool: asyncpg.Pool, doc_id: str, chunk_count: int) -> None:
    await pool.execute(
        """
        UPDATE knowledge_documents
        SET    chunk_count = $2, ingest_status = 'READY', updated_at = NOW()
        WHERE  id = $1
        """,
        doc_id, chunk_count,
    )
    await pool.execute(
        """
        UPDATE knowledge_bases
        SET    chunk_count = (SELECT coalesce(SUM(chunk_count), 0) FROM knowledge_documents WHERE knowledge_base_id = (SELECT knowledge_base_id FROM knowledge_documents WHERE id = $1)),
               document_count = (SELECT COUNT(*) FROM knowledge_documents WHERE knowledge_base_id = (SELECT knowledge_base_id FROM knowledge_documents WHERE id = $1)),
               status = 'READY',
               updated_at = NOW()
        WHERE  id = (SELECT knowledge_base_id FROM knowledge_documents WHERE id = $1)
        """,
        doc_id,
    )


async def mark_error(pool: asyncpg.Pool, doc_id: str, err: str) -> None:
    await pool.execute(
        """UPDATE knowledge_documents
           SET ingest_status = 'ERROR', ingest_error = $2, updated_at = NOW()
           WHERE id = $1""",
        doc_id, err[:1000],
    )


# ----- Worker loop -----------------------------------------------------------


async def process_one(pool: asyncpg.Pool, qdrant: AsyncQdrantClient, doc_id: str) -> None:
    loaded = await load_document(pool, doc_id)
    if loaded is None:
        log.warn("document not found", doc_id=doc_id)
        return
    doc, kb = loaded
    log.info("ingest start", doc_id=doc.id, kb=kb.id, source=doc.source)
    try:
        text = await fetch_and_parse(doc)
        chunks = chunk_text(text)
        if not chunks:
            await mark_ready(pool, doc.id, 0)
            return
        vectors = await embed_chunks(kb.embed_model, chunks)
        if any(len(v) != kb.embed_dims for v in vectors):
            raise ValueError(
                f"embedding dim mismatch (kb={kb.embed_dims}, got={[len(v) for v in vectors][:3]})"
            )
        await ensure_collection(qdrant, kb)
        await upsert_chunks(qdrant, kb, doc, chunks, vectors)
        await mark_ready(pool, doc.id, len(chunks))
        log.info("ingest done", doc_id=doc.id, chunks=len(chunks))
    except Exception as e:  # noqa: BLE001
        log.exception("ingest failed", doc_id=doc.id)
        await mark_error(pool, doc.id, str(e))


async def run() -> None:
    """Entry point — connect to Postgres + Qdrant + RabbitMQ and consume."""
    pool = await asyncpg.create_pool(settings.database_url, min_size=2, max_size=8)
    qdrant = AsyncQdrantClient(url=settings.qdrant_url)
    conn = await aio_pika.connect_robust(settings.rabbitmq_url)
    async with conn:
        ch = await conn.channel()
        await ch.set_qos(prefetch_count=8)
        queue = await ch.declare_queue("com0.kb.ingest", durable=True)

        async with queue.iterator() as it:
            async for msg in it:
                async with msg.process():
                    try:
                        body = json.loads(msg.body)
                        doc_id = body.get("documentId")
                        if not doc_id:
                            log.warn("missing documentId, skipping", body=body)
                            continue
                        await process_one(pool, qdrant, doc_id)
                    except Exception:
                        log.exception("worker handler error")


def _load_jsonb(v: Any) -> dict[str, Any]:
    if v is None:
        return {}
    if isinstance(v, dict):
        return v
    if isinstance(v, str):
        try:
            return json.loads(v)
        except json.JSONDecodeError:
            return {}
    return {}


def chunk_iter(items: Iterable[Any], n: int) -> Iterable[list[Any]]:
    batch: list[Any] = []
    for it in items:
        batch.append(it)
        if len(batch) >= n:
            yield batch
            batch = []
    if batch:
        yield batch


if __name__ == "__main__":
    asyncio.run(run())
