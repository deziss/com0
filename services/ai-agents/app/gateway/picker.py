"""Cost + latency-aware model picker.

The LLM gateway accepts two model-ref shapes:

  • ``provider:model_id`` — caller picked an exact model, picker is a no-op.
  • ``auto:<policy>``     — picker selects the best ``provider:model`` for
    the policy + capabilities + estimated token budget.

Policies (see ``Policy``):

  • ``cheapest``  — minimise estimated dollar cost.
  • ``fastest``   — minimise p50 latency, ignoring price.
  • ``balanced``  — minimise a score of ``cost + latency_penalty`` so
    a 2× slower model isn't picked just because it's 10% cheaper.

Cards live in ``llm_model_cards``; the table is hot-cached in memory
for 60s so the picker doesn't add a DB round-trip to every LLM call.
"""
from __future__ import annotations

import math
import time
from dataclasses import dataclass
from typing import Iterable, Literal

import asyncpg
import structlog

log = structlog.get_logger()

Policy = Literal["cheapest", "fastest", "balanced"]


@dataclass(frozen=True)
class ModelCard:
    provider: str
    model_id: str
    context_window: int
    capabilities: frozenset[str]
    input_micros_per_mtok: int
    output_micros_per_mtok: int
    p50_latency_ms: int | None
    p95_latency_ms: int | None
    enabled: bool

    @property
    def ref(self) -> str:
        return f"{self.provider}:{self.model_id}"

    def estimated_cost_micros(self, *, input_tokens: int, output_tokens: int) -> int:
        return (
            input_tokens * self.input_micros_per_mtok // 1_000_000
            + output_tokens * self.output_micros_per_mtok // 1_000_000
        )


# ---------------------------------------------------------------------------
# Cache
# ---------------------------------------------------------------------------


_CACHE: dict[str, tuple[float, list[ModelCard]]] = {}
_TTL_S = 60.0


async def load_cards(pool: asyncpg.Pool) -> list[ModelCard]:
    cached = _CACHE.get("all")
    if cached and time.monotonic() - cached[0] < _TTL_S:
        return cached[1]
    rows = await pool.fetch(
        """
        SELECT provider, model_id, context_window, capabilities,
               input_micros_per_mtok, output_micros_per_mtok,
               p50_latency_ms, p95_latency_ms, enabled
        FROM   llm_model_cards
        WHERE  enabled = TRUE
        """
    )
    cards = [
        ModelCard(
            provider=r["provider"],
            model_id=r["model_id"],
            context_window=int(r["context_window"]),
            capabilities=frozenset(r["capabilities"] or []),
            input_micros_per_mtok=int(r["input_micros_per_mtok"]),
            output_micros_per_mtok=int(r["output_micros_per_mtok"]),
            p50_latency_ms=r["p50_latency_ms"],
            p95_latency_ms=r["p95_latency_ms"],
            enabled=bool(r["enabled"]),
        )
        for r in rows
    ]
    _CACHE["all"] = (time.monotonic(), cards)
    return cards


def invalidate_cache() -> None:
    _CACHE.clear()


# ---------------------------------------------------------------------------
# Picker
# ---------------------------------------------------------------------------


class NoCandidate(RuntimeError):
    """No model card satisfies the constraints."""


def pick(
    cards: Iterable[ModelCard],
    *,
    policy: Policy = "balanced",
    required_capabilities: Iterable[str] = (),
    min_context: int = 0,
    est_input_tokens: int = 1000,
    est_output_tokens: int = 500,
    allowed_providers: Iterable[str] | None = None,
) -> ModelCard:
    """Apply filters then minimise the policy's objective.

    Pure function — no I/O, no globals. The caller passes the candidate
    list (usually the cached output of ``load_cards``).
    """
    req_caps = frozenset(required_capabilities)
    allowed = frozenset(allowed_providers) if allowed_providers else None
    candidates = [
        c for c in cards
        if c.enabled
        and c.context_window >= min_context
        and req_caps.issubset(c.capabilities)
        and (allowed is None or c.provider in allowed)
    ]
    if not candidates:
        raise NoCandidate(
            f"no model satisfies capabilities={sorted(req_caps)} "
            f"min_context={min_context} providers={sorted(allowed) if allowed else 'any'}"
        )

    if policy == "cheapest":
        key = lambda c: (  # noqa: E731
            c.estimated_cost_micros(input_tokens=est_input_tokens, output_tokens=est_output_tokens),
            c.p50_latency_ms or math.inf,
        )
    elif policy == "fastest":
        key = lambda c: (  # noqa: E731
            c.p50_latency_ms if c.p50_latency_ms is not None else math.inf,
            c.estimated_cost_micros(input_tokens=est_input_tokens, output_tokens=est_output_tokens),
        )
    else:  # balanced
        # Cost in micros, latency in ms. Scale latency so 1000ms ≈ $0.01
        # ($10k micros) of penalty — within an order of magnitude of how
        # most cost/latency trade-offs actually rank in production.
        def key(c: ModelCard) -> tuple[int, str]:
            cost = c.estimated_cost_micros(
                input_tokens=est_input_tokens, output_tokens=est_output_tokens
            )
            lat = c.p50_latency_ms if c.p50_latency_ms is not None else 2000
            return (cost + lat * 10, c.ref)

    chosen = min(candidates, key=key)
    log.debug(
        "llm picker",
        policy=policy, chosen=chosen.ref,
        candidates=[c.ref for c in candidates],
    )
    return chosen
