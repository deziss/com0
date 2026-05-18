"""Unit tests for the runtime state-graph wiring.

These tests exercise the routing logic — not the LLM call itself.
They monkeypatch the three node functions with deterministic stubs and
assert that:

  • A blocked input short-circuits to END.
  • A clean LLM turn that emits a final answer flows
    input_guard → model → output_guard → END.
  • A turn that emits a tool call loops back to ``model``.
  • The iteration cap forces the loop to terminate even if the stub
    keeps returning tool calls.
"""
from __future__ import annotations

import asyncio
from typing import Any

import pytest

from app.agents.runtime import (
    MAX_ITERATIONS,
    _after_input_guard,
    _after_model,
    _build_default_graph,
)


def _state(**overrides: Any) -> dict[str, Any]:
    base = {
        "history": [{"role": "user", "content": "hello"}],
        "step_index": 1,
        "iteration": 0,
        "tokens_in": 0,
        "tokens_out": 0,
        "final": None,
        "block_reason": None,
    }
    base.update(overrides)
    return base


def test_after_input_guard_routes_to_model_when_clean():
    assert _after_input_guard(_state()) == "model"


def test_after_input_guard_routes_to_end_when_blocked():
    assert _after_input_guard(_state(block_reason="bad input")) == "__end__"


def test_after_model_routes_to_output_guard_on_final():
    assert _after_model(_state(final={"text": "done"})) == "output_guard"


def test_after_model_loops_when_no_final():
    assert _after_model(_state(iteration=2)) == "model"


def test_after_model_force_terminates_at_iteration_cap():
    s = _state(iteration=MAX_ITERATIONS)
    assert _after_model(s) == "output_guard"
    assert s["final"]["stopReason"] == "max_iterations"


def test_after_model_short_circuits_on_block_reason():
    assert _after_model(_state(block_reason="model error: boom")) == "__end__"


@pytest.mark.asyncio
async def test_graph_runs_end_to_end_with_stubbed_nodes(monkeypatch):
    """Smoke test: stub the three node fns so the compiled graph runs
    deterministically and assert the terminal state."""
    from app.agents import runtime as rt

    async def fake_input(state):
        state["step_index"] += 1
        return {}

    async def fake_model(state):
        state["step_index"] += 1
        state["iteration"] += 1
        state["final"] = {"text": "ok"}
        return {}

    async def fake_output(state):
        state["step_index"] += 1
        return {}

    monkeypatch.setattr(rt, "_input_guard_node", fake_input)
    monkeypatch.setattr(rt, "_model_node", fake_model)
    monkeypatch.setattr(rt, "_output_guard_node", fake_output)

    compiled = _build_default_graph().compile()
    terminal, steps = await compiled.invoke(_state())
    visited = [s.node for s in steps]
    assert visited == ["input_guard", "model", "output_guard"]
    assert terminal["final"] == {"text": "ok"}


@pytest.mark.asyncio
async def test_graph_loops_until_cap(monkeypatch):
    """A model node that never produces a final answer must terminate
    via the iteration cap and still pass through output_guard."""
    from app.agents import runtime as rt

    async def fake_input(state):
        return {}

    async def fake_model(state):
        state["iteration"] += 1
        # Never sets final — relies on the cap to terminate.
        return {}

    async def fake_output(state):
        return {}

    monkeypatch.setattr(rt, "_input_guard_node", fake_input)
    monkeypatch.setattr(rt, "_model_node", fake_model)
    monkeypatch.setattr(rt, "_output_guard_node", fake_output)

    compiled = _build_default_graph().compile()
    terminal, steps = await compiled.invoke(_state(), )
    model_steps = [s for s in steps if s.node == "model"]
    assert len(model_steps) == MAX_ITERATIONS
    assert terminal["final"]["stopReason"] == "max_iterations"
    assert steps[-1].node == "output_guard"
