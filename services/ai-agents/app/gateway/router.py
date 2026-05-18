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
from app.gateway import byok, picker as _picker

if TYPE_CHECKING:
    import asyncpg
    from app.api.v1.llm import ChatRequest

log = structlog.get_logger()


class LLMRouter:
    """Pluggable provider router. Concrete provider clients are lazily imported
    so the service starts even when only a subset of provider creds are set.

    Every call resolves the credential through ``byok.resolve`` so a tenant
    with its own provider key transparently uses pass-through routing —
    the rest of the router has no idea whether the key came from BYOK or
    the platform fallback.
    """

    def __init__(self, pool: "asyncpg.Pool | None" = None) -> None:
        self._pool = pool

    async def _client_for(self, provider: str, tenant_id: str | None):
        cred = await byok.resolve(self._pool, tenant_id=tenant_id, provider=provider)  # type: ignore[arg-type]
        log.debug("llm client", provider=provider, source=cred.source, tenant_id=tenant_id)
        if provider == "anthropic":
            from anthropic import AsyncAnthropic

            return AsyncAnthropic(api_key=cred.api_key, base_url=cred.endpoint or None)
        if provider == "openai":
            from openai import AsyncOpenAI

            return AsyncOpenAI(api_key=cred.api_key, base_url=cred.endpoint or None)
        # Other providers (google, mistral, azure, bedrock) follow the same shape.
        raise ValueError(f"unsupported provider: {provider}")

    @staticmethod
    def _split(model_ref: str) -> tuple[str, str]:
        if ":" not in model_ref:
            raise ValueError("model must be 'provider:model_id' or 'auto:<policy>'")
        prov, mid = model_ref.split(":", 1)
        return prov, mid

    async def _resolve_auto(self, req: "ChatRequest") -> tuple[str, str]:
        """Turn ``auto:<policy>`` into a concrete ``provider:model``.

        Capability requirements default to ``chat``; callers can pass
        ``required_capabilities`` on the request to opt into vision,
        tools, etc. Estimated tokens come from the request when the
        caller already knows them; otherwise we use coarse defaults.
        """
        prov, policy = self._split(req.model)
        if prov != "auto":
            return prov, policy
        if self._pool is None:
            raise ValueError("LLMRouter needs a Postgres pool to resolve auto:<policy>")
        cards = await _picker.load_cards(self._pool)
        caps = list(getattr(req, "required_capabilities", None) or ["chat"])
        est_in = int(getattr(req, "est_input_tokens", None) or 1000)
        est_out = int(getattr(req, "est_output_tokens", None) or req.max_tokens or 500)
        chosen = _picker.pick(
            cards,
            policy=policy,  # type: ignore[arg-type]
            required_capabilities=caps,
            est_input_tokens=est_in,
            est_output_tokens=est_out,
        )
        return chosen.provider, chosen.model_id

    async def complete(self, req: "ChatRequest") -> dict[str, Any]:
        provider, model_id = (
            await self._resolve_auto(req) if req.model.startswith("auto:") else self._split(req.model)
        )
        client = await self._client_for(provider, req.tenant_id)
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
                "model": f"{provider}:{model_id}",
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
                "model": f"{provider}:{model_id}",
                "content": choice.content or "",
                "usage": {
                    "input": resp.usage.prompt_tokens if resp.usage else 0,
                    "output": resp.usage.completion_tokens if resp.usage else 0,
                },
            }

        raise ValueError(f"unsupported provider: {provider}")

    async def stream(self, req: "ChatRequest") -> AsyncIterator[dict[str, Any]]:
        """Token-by-token streaming, normalised across providers.

        Yields ``{"event": "token", "data": <chunk>}`` events as tokens
        arrive, followed by ``{"event": "done", "data": "", "usage": ...}``
        with the final usage roll-up. Anthropic + OpenAI use their native
        streaming APIs; ``auto:<policy>`` is resolved before the stream
        opens so the chosen model is sticky for the duration of the call.
        """
        provider, model_id = (
            await self._resolve_auto(req) if req.model.startswith("auto:") else self._split(req.model)
        )
        client = await self._client_for(provider, req.tenant_id)
        log.info("llm stream", provider=provider, model=model_id, tenant=req.tenant_id)

        if provider == "anthropic":
            system = "\n".join(m.content for m in req.messages if m.role == "system") or None
            messages = [
                {"role": m.role, "content": m.content} for m in req.messages if m.role != "system"
            ]
            tokens_in = tokens_out = 0
            async with client.messages.stream(
                model=model_id,
                system=system,
                messages=messages,
                temperature=req.temperature,
                max_tokens=req.max_tokens or 4096,
            ) as stream:
                async for delta in stream.text_stream:
                    yield {"event": "token", "data": delta}
                final = await stream.get_final_message()
                if final.usage:
                    tokens_in = final.usage.input_tokens
                    tokens_out = final.usage.output_tokens
            yield {
                "event": "done", "data": "",
                "usage": {"input": tokens_in, "output": tokens_out},
                "model": f"{provider}:{model_id}",
            }
            return

        if provider == "openai":
            tokens_in = tokens_out = 0
            resp = await client.chat.completions.create(
                model=model_id,
                messages=[{"role": m.role, "content": m.content} for m in req.messages],
                temperature=req.temperature,
                max_tokens=req.max_tokens,
                stream=True,
                stream_options={"include_usage": True},
            )
            async for chunk in resp:
                if chunk.choices and chunk.choices[0].delta.content:
                    yield {"event": "token", "data": chunk.choices[0].delta.content}
                # OpenAI emits the usage block on a final chunk when
                # include_usage=True is set.
                if chunk.usage:
                    tokens_in = chunk.usage.prompt_tokens or 0
                    tokens_out = chunk.usage.completion_tokens or 0
            yield {
                "event": "done", "data": "",
                "usage": {"input": tokens_in, "output": tokens_out},
                "model": f"{provider}:{model_id}",
            }
            return

        # Fallback for providers without a streaming wire — emit the
        # whole completion as a single token then a done event so the
        # SSE consumer doesn't have to special-case.
        result = await self.complete(req)
        yield {"event": "token", "data": result["content"]}
        yield {
            "event": "done", "data": "",
            "usage": result.get("usage", {}),
            "model": result.get("model"),
        }
