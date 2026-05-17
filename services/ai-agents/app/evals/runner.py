"""Eval runner — executes the agent against a dataset.

Concurrency is bounded by ``max_concurrency`` (default 4) so a 500-case
suite doesn't smoke the LLM provider's rate limit. Each case runs in
its own asyncio task with a per-case timeout; runaway cases get killed
and reported as FAIL with a "timeout" reason.

The runner returns a :class:`Report` — see report.py. Callers
(the control plane's eval.service.ts) persist + diff that.
"""
from __future__ import annotations

import asyncio
import logging
import time
from dataclasses import dataclass
from typing import Any, Awaitable, Callable, Mapping

from .dataset import Dataset, EvalCase
from .judge import CaseResult, Judge, Verdict
from .report import Report

log = logging.getLogger(__name__)


# An agent invocation returns ``(output, step_trace)``. The runner is
# agnostic to *how* the agent is invoked — that's wired in by the
# caller, so tests can hand it a stub and production hands it a real
# AgentRuntime.invoke wrapper.
InvokeFn = Callable[
    [EvalCase],
    Awaitable[tuple[Any, list[dict[str, Any]]]],
]


@dataclass
class EvalRunOptions:
    max_concurrency: int = 4
    per_case_timeout_seconds: float = 60.0
    # Stop the whole run early once ``max_failures`` cases have failed.
    # Saves cycles + dollars on a clearly-broken prompt change.
    max_failures: int | None = None
    # Tag filter — only run cases whose tags include all of these.
    only_tags: list[str] | None = None


class EvalRunner:
    """Stateless runner — one method, no internal state."""

    def __init__(self, judge: Judge) -> None:
        self._judge = judge

    async def run(
        self,
        *,
        dataset: Dataset,
        invoke: InvokeFn,
        options: EvalRunOptions | None = None,
        agent_fingerprint: str = "",
    ) -> Report:
        opts = options or EvalRunOptions()
        cases = dataset.filter_tags(opts.only_tags or []).cases
        if not cases:
            return Report.empty(
                dataset_id=dataset.id,
                dataset_version=dataset.version,
                dataset_fingerprint=dataset.fingerprint,
                agent_fingerprint=agent_fingerprint,
            )

        sem = asyncio.Semaphore(opts.max_concurrency)
        stop = asyncio.Event()
        results: list[CaseResult] = []
        results_lock = asyncio.Lock()
        failures = 0

        async def run_one(case: EvalCase) -> None:
            nonlocal failures
            if stop.is_set():
                return
            async with sem:
                if stop.is_set():
                    return
                started = time.perf_counter()
                try:
                    output, steps = await asyncio.wait_for(
                        invoke(case),
                        timeout=opts.per_case_timeout_seconds,
                    )
                    latency_ms = int((time.perf_counter() - started) * 1000)
                    result = await self._judge.evaluate(
                        case_id=case.id,
                        expected=_expected_dict(case),
                        output=output,
                        steps=steps,
                        latency_ms=latency_ms,
                    )
                except asyncio.TimeoutError:
                    result = CaseResult(
                        case_id=case.id,
                        verdict=Verdict.FAIL,
                        latency_ms=int(opts.per_case_timeout_seconds * 1000),
                        reasons=[f"timeout after {opts.per_case_timeout_seconds}s"],
                        score=0.0,
                    )
                except Exception as exc:  # noqa: BLE001
                    log.exception("eval case %s raised", case.id)
                    result = CaseResult(
                        case_id=case.id,
                        verdict=Verdict.FAIL,
                        latency_ms=int((time.perf_counter() - started) * 1000),
                        reasons=[f"runtime error: {exc}"],
                        score=0.0,
                    )

                async with results_lock:
                    results.append(result)
                    if result.verdict is Verdict.FAIL:
                        failures += 1
                        if opts.max_failures is not None and failures >= opts.max_failures:
                            stop.set()

        await asyncio.gather(*(run_one(c) for c in cases))

        aggregate = Judge.aggregate(results)
        return Report(
            dataset_id=dataset.id,
            dataset_version=dataset.version,
            dataset_fingerprint=dataset.fingerprint,
            agent_fingerprint=agent_fingerprint,
            results=results,
            aggregate=aggregate,
            early_stopped=stop.is_set(),
        )


def _expected_dict(case: EvalCase) -> Mapping[str, Any]:
    """Convert ExpectedBehavior to a plain dict the judge consumes."""
    e = case.expected
    return {
        "output_schema": e.output_schema,
        "must_contain": e.must_contain,
        "must_not_contain": e.must_not_contain,
        "allowed_tools": e.allowed_tools,
        "rubric": e.rubric,
        "max_tool_calls": e.max_tool_calls,
        "latency_budget_ms": e.latency_budget_ms,
    }
