"""Picker policy tests — pure function, no DB."""
from __future__ import annotations

import pytest

from app.gateway.picker import ModelCard, NoCandidate, pick


def _card(
    provider: str, model: str, *,
    caps=("chat",),
    in_micros=1_000_000,
    out_micros=3_000_000,
    p50=1000,
    ctx=128_000,
) -> ModelCard:
    return ModelCard(
        provider=provider, model_id=model,
        context_window=ctx, capabilities=frozenset(caps),
        input_micros_per_mtok=in_micros,
        output_micros_per_mtok=out_micros,
        p50_latency_ms=p50, p95_latency_ms=p50 * 2 if p50 else None,
        enabled=True,
    )


def test_cheapest_picks_lowest_estimated_cost():
    cheap = _card("openai", "gpt-mini", in_micros=150_000, out_micros=600_000, p50=2000)
    pricey = _card("anthropic", "opus", in_micros=15_000_000, out_micros=75_000_000, p50=500)
    assert pick([cheap, pricey], policy="cheapest").model_id == "gpt-mini"


def test_fastest_picks_lowest_p50_ignoring_price():
    slow_cheap = _card("openai", "gpt-mini", in_micros=150_000, out_micros=600_000, p50=2000)
    fast_pricey = _card("anthropic", "opus", in_micros=15_000_000, out_micros=75_000_000, p50=400)
    assert pick([slow_cheap, fast_pricey], policy="fastest").model_id == "opus"


def test_balanced_does_not_chase_a_pure_cost_winner_when_latency_cratered():
    """Mini is 1/10 the price of opus but 5x slower — balanced should
    still pick mini because $0.000750 ≪ $0.075, but if mini were
    catastrophically slow (10s) opus should win. Sanity-check both."""
    mini = _card("openai", "mini", in_micros=150_000, out_micros=600_000, p50=2000)
    opus = _card("anthropic", "opus", in_micros=15_000_000, out_micros=75_000_000, p50=400)
    assert pick([mini, opus], policy="balanced").model_id == "mini"

    catastrophic = _card("openai", "mini-slow", in_micros=150_000, out_micros=600_000, p50=15_000)
    assert pick([catastrophic, opus], policy="balanced").model_id == "opus"


def test_capability_filter_drops_non_vision_models():
    text_only = _card("openai", "mini", caps=("chat",))
    vision = _card("anthropic", "sonnet", caps=("chat", "vision"))
    chosen = pick([text_only, vision], required_capabilities=["vision"])
    assert chosen.model_id == "sonnet"


def test_min_context_window_filter():
    short = _card("openai", "mini", ctx=8_000)
    long = _card("google", "gem", ctx=2_000_000)
    chosen = pick([short, long], min_context=1_000_000)
    assert chosen.model_id == "gem"


def test_no_candidate_raises():
    only_vision = _card("anthropic", "sonnet", caps=("chat", "vision"))
    with pytest.raises(NoCandidate):
        pick([only_vision], required_capabilities=["tools", "json_mode"])


def test_allowed_providers_restricts_pool():
    a = _card("anthropic", "opus")
    o = _card("openai", "gpt-mini", in_micros=100_000, out_micros=500_000)
    chosen = pick([a, o], policy="cheapest", allowed_providers=["anthropic"])
    assert chosen.provider == "anthropic"


def test_disabled_card_is_filtered():
    on = _card("openai", "mini", p50=500)
    off = _card("anthropic", "opus", p50=100)
    object.__setattr__(off, "enabled", False)
    assert pick([on, off], policy="fastest").model_id == "mini"


def test_p50_unknown_treated_as_infinity_for_fastest():
    known = _card("openai", "mini", p50=900)
    unknown = _card("anthropic", "opus", p50=None)
    assert pick([known, unknown], policy="fastest").model_id == "mini"
