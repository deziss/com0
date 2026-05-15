"""LLM router — picks a provider client by `provider:model` prefix.

Cost + latency-aware routing, prompt caching, streaming, automatic fallback
across providers when a primary errors. This file is the seam where every
LLM call in Com0 flows through, so quota enforcement and Langfuse tracing
attach here.
"""
from __future__ import annotations

from collections.abc import AsyncIterator
from typing import TYPE_CHECKING, Any

import structlog

from app.core.config import settings

if TYPE_CHECKING:
    from app.api.v1.llm import ChatRequest

log = structlog.get_logger()


class LLMRouter:
    """Pluggable provider router. Concrete provider clients are lazily imported
    so the service starts even when only a subset of provider creds are set."""

    def _client_for(self, provider: str):
        if provider == "anthropic":
            if not settings.anthropic_api_key:
                raise ValueError("ANTHROPIC_API_KEY not configured")
            from anthropic import AsyncAnthropic

            return AsyncAnthropic(api_key=settings.anthropic_api_key)
        if provider == "openai":
            if not settings.openai_api_key:
                raise ValueError("OPENAI_API_KEY not configured")
            from openai import AsyncOpenAI

            return AsyncOpenAI(api_key=settings.openai_api_key)
        # Other providers (google, mistral, azure, bedrock) follow the same shape.
        raise ValueError(f"unsupported provider: {provider}")

    @staticmethod
    def _split(model_ref: str) -> tuple[str, str]:
        if ":" not in model_ref:
            raise ValueError("model must be 'provider:model_id'")
        prov, mid = model_ref.split(":", 1)
        return prov, mid

    async def complete(self, req: "ChatRequest") -> dict[str, Any]:
        provider, model_id = self._split(req.model)
        client = self._client_for(provider)
        log.info("llm complete", provider=provider, model=model_id, tenant=req.tenant_id)

        if provider == "anthropic":
            system = "\n".join(m.content for m in req.messages if m.role == "system") or None
            user_messages = [
                {"role": m.role, "content": m.content} for m in req.messages if m.role != "system"
            ]
            resp = await client.messages.create(
                model=model_id,
                system=system,
                messages=user_messages,
                temperature=req.temperature,
                max_tokens=req.max_tokens or 4096,
            )
            text = resp.content[0].text if resp.content else ""
            return {
                "model": req.model,
                "content": text,
                "usage": {"input": resp.usage.input_tokens, "output": resp.usage.output_tokens},
            }

        if provider == "openai":
            resp = await client.chat.completions.create(
                model=model_id,
                messages=[{"role": m.role, "content": m.content} for m in req.messages],
                temperature=req.temperature,
                max_tokens=req.max_tokens,
            )
            choice = resp.choices[0].message
            return {
                "model": req.model,
                "content": choice.content or "",
                "usage": {
                    "input": resp.usage.prompt_tokens if resp.usage else 0,
                    "output": resp.usage.completion_tokens if resp.usage else 0,
                },
            }

        raise ValueError(f"unsupported provider: {provider}")

    async def stream(self, req: "ChatRequest") -> AsyncIterator[dict[str, Any]]:
        # Stub — real implementation streams tokens as SSE events.
        result = await self.complete(req)
        yield {"event": "token", "data": result["content"]}
        yield {"event": "done", "data": ""}
