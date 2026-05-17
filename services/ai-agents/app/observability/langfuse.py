"""Langfuse traces — LLM observability for agent runs.

Langfuse (self-hostable) gives us per-run traces with inputs, outputs,
token counts, latencies, prompts, and human eval scores in one place.
We wrap the SDK with two helpers:

  • ``trace_agent_run(...)``     — opens a trace for a whole agent invocation
  • ``log_llm_generation(...)``  — adds a generation child span with usage

Both are no-ops when ``LANGFUSE_SECRET_KEY`` is unset, so local dev
doesn't need a running Langfuse pod. Production deployments mount the
two env keys via a Kubernetes Secret.
"""
from __future__ import annotations

import contextlib
import logging
import os
from typing import Any, Iterator

log = logging.getLogger(__name__)

try:
    from langfuse import Langfuse  # type: ignore[import-not-found]
except ImportError:  # pragma: no cover - optional dep
    Langfuse = None  # type: ignore[assignment]


class _NoopTrace:
    """Stand-in returned when Langfuse is disabled.

    Implements the methods the rest of the agent runtime calls so the
    happy path doesn't have to thread ``if langfuse:`` checks everywhere.
    """

    def generation(self, **_: Any) -> "_NoopTrace":
        return self

    def update(self, **_: Any) -> None:
        return None

    def score(self, **_: Any) -> None:
        return None

    def event(self, **_: Any) -> None:
        return None


class Langfuser:
    """Thin facade so the agent runtime imports one symbol."""

    def __init__(self) -> None:
        secret = os.environ.get("LANGFUSE_SECRET_KEY")
        public = os.environ.get("LANGFUSE_PUBLIC_KEY")
        host = os.environ.get("LANGFUSE_HOST", "https://cloud.langfuse.com")
        self._client: Any
        if Langfuse and secret and public:
            self._client = Langfuse(secret_key=secret, public_key=public, host=host)
            log.info("langfuse enabled", extra={"host": host})
        else:
            self._client = None

    @contextlib.contextmanager
    def trace_agent_run(
        self,
        *,
        run_id: str,
        tenant_id: str,
        agent_id: str,
        agent_name: str | None = None,
        user_id: str | None = None,
        input_: dict[str, Any] | None = None,
        metadata: dict[str, Any] | None = None,
    ) -> Iterator[Any]:
        """Context manager that yields a trace handle.

        On normal exit we flush the trace; on exception we record the
        exception and re-raise so the agent runtime's own error handling
        still fires.
        """
        if not self._client:
            yield _NoopTrace()
            return

        trace = self._client.trace(
            id=run_id,
            name=agent_name or f"agent:{agent_id}",
            user_id=user_id,
            session_id=tenant_id,
            input=input_,
            metadata={"tenantId": tenant_id, "agentId": agent_id, **(metadata or {})},
        )
        try:
            yield trace
        except Exception as exc:
            trace.update(level="ERROR", status_message=str(exc)[:500])
            raise
        finally:
            try:
                self._client.flush()
            except Exception as exc:  # pragma: no cover
                log.warning("langfuse flush failed: %s", exc)

    def log_llm_generation(
        self,
        trace: Any,
        *,
        name: str,
        model: str,
        prompt: Any,
        completion: str | None,
        prompt_tokens: int | None = None,
        completion_tokens: int | None = None,
        latency_ms: int | None = None,
        metadata: dict[str, Any] | None = None,
    ) -> None:
        if isinstance(trace, _NoopTrace):
            return
        gen = trace.generation(
            name=name,
            model=model,
            input=prompt,
            output=completion,
            usage={
                "input": prompt_tokens or 0,
                "output": completion_tokens or 0,
            } if (prompt_tokens or completion_tokens) else None,
            metadata=metadata or {},
        )
        if latency_ms is not None:
            gen.update(metadata={"latency_ms": latency_ms, **(metadata or {})})


# Module-level singleton — every import shares one connection pool.
langfuser = Langfuser()
