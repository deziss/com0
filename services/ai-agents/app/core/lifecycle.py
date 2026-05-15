"""Startup / shutdown hooks — DB pool, Redis, message bus, vector store."""
from __future__ import annotations

import asyncpg
import redis.asyncio as redis
import structlog
from fastapi import FastAPI
from qdrant_client import AsyncQdrantClient

from app.core.config import settings

log = structlog.get_logger()


async def startup(app: FastAPI) -> None:
    app.state.pg = await asyncpg.create_pool(settings.database_url, min_size=2, max_size=20)
    app.state.redis = await redis.from_url(settings.redis_url, decode_responses=True)
    app.state.qdrant = AsyncQdrantClient(url=settings.qdrant_url)
    log.info("ai-agents resources connected")


async def shutdown(app: FastAPI) -> None:
    pg = getattr(app.state, "pg", None)
    if pg is not None:
        await pg.close()
    r = getattr(app.state, "redis", None)
    if r is not None:
        await r.aclose()
    qd = getattr(app.state, "qdrant", None)
    if qd is not None:
        await qd.close()
    log.info("ai-agents shutdown complete")
