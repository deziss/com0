"""Com0 AI plane entrypoint — FastAPI app.

Hosts the LLM gateway, agent runtime, RAG retrieval, and tool registry.
The control plane talks to this service over HTTP/SSE for synchronous calls
and over RabbitMQ for fire-and-forget agent triggers.
"""
from __future__ import annotations

from contextlib import asynccontextmanager

import structlog
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from prometheus_client import make_asgi_app

from app.api.v1 import router as v1_router
from app.core.config import settings
from app.core.lifecycle import startup, shutdown
from app.observability.otel import setup_otel

log = structlog.get_logger()


@asynccontextmanager
async def lifespan(app: FastAPI):
    setup_otel(service_name=settings.service_name, otlp_endpoint=settings.otel_endpoint)
    await startup(app)
    log.info("ai-agents ready", port=settings.port)
    try:
        yield
    finally:
        await shutdown(app)


app = FastAPI(
    title="Com0 AI Plane",
    version="0.1.0",
    description="LLM gateway · agent runtime · RAG · workflows",
    lifespan=lifespan,
    openapi_url="/openapi.json",
    docs_url="/docs",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origins,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.mount("/metrics", make_asgi_app())
app.include_router(v1_router, prefix="/v1")


@app.get("/health", tags=["health"])
async def health() -> dict[str, str]:
    return {"status": "ok", "service": settings.service_name}


if __name__ == "__main__":
    import uvicorn

    uvicorn.run("app.main:app", host="0.0.0.0", port=settings.port, reload=True)
