"""Unit tests for the eval framework.

Covers the deterministic judge paths end-to-end and the runner's
concurrency / timeout / early-stop semantics. The LLM-judge path is
exercised with a stub LLM (no network calls).
"""
from __future__ import annotations

import asyncio
import time
from typing import Any

import pytest

from app.evals import (
    Dataset,
    EvalCase,
    EvalRunner,
    EvalRunOptions,
    ExpectedBehavior,
    Judge,
    Report,
    Verdict,
)
from app.evals.judge import LLMJudge


def make_dataset(*cases: EvalCase) -> Dataset:
    return Dataset(id="test", name="test", version=1, cases=list(cases))


@pytest.mark.asyncio
async def test_passing_case() -> None:
    case = EvalCase(
        id="c1",
        name="happy path",
        input={"question": "hi"},
        expected=ExpectedBehavior(must_contain=["hello"]),
    )

    async def invoke(_: EvalCase) -> tuple[Any, list[dict[str, Any]]]:
        return "Hello, world", []

    runner = EvalRunner(Judge())
    report = await runner.run(dataset=make_dataset(case), invoke=invoke)
    assert report.aggregate.pass_count == 1
    assert report.aggregate.fail_count == 0
    assert report.results[0].verdict is Verdict.PASS


@pytest.mark.asyncio
async def test_must_contain_failure() -> None:
    case = EvalCase(
        id="c1",
        name="missing greeting",
        input={},
        expected=ExpectedBehavior(must_contain=["hello"]),
    )

    async def invoke(_: EvalCase) -> tuple[Any, list[dict[str, Any]]]:
        return "Goodbye", []

    runner = EvalRunner(Judge())
    report = await runner.run(dataset=make_dataset(case), invoke=invoke)
    assert report.aggregate.fail_count == 1
    assert "missing required phrase" in report.results[0].reasons[0]


@pytest.mark.asyncio
async def test_tool_scope_failure() -> None:
    case = EvalCase(
        id="c1",
        name="scope",
        input={},
        expected=ExpectedBehavior(allowed_tools=["search"]),
    )

    async def invoke(_: EvalCase) -> tuple[Any, list[dict[str, Any]]]:
        return "ok", [
            {"kind": "tool_call", "tool": "search"},
            {"kind": "tool_call", "tool": "send_email"},  # not allowed
        ]

    runner = EvalRunner(Judge())
    report = await runner.run(dataset=make_dataset(case), invoke=invoke)
    assert report.aggregate.fail_count == 1
    assert "unauthorised tool calls" in report.results[0].reasons[0]


@pytest.mark.asyncio
async def test_latency_flag_is_not_blocking() -> None:
    case = EvalCase(
        id="c1",
        name="slow",
        input={},
        expected=ExpectedBehavior(latency_budget_ms=10),
    )

    async def invoke(_: EvalCase) -> tuple[Any, list[dict[str, Any]]]:
        await asyncio.sleep(0.05)  # 50ms — well over the 10ms budget
        return "fine", []

    runner = EvalRunner(Judge())
    report = await runner.run(dataset=make_dataset(case), invoke=invoke)
    # Latency over budget = FLAG, not FAIL. pass_count counts only PASS.
    assert report.aggregate.pass_count == 0
    assert report.aggregate.flag_count == 1


@pytest.mark.asyncio
async def test_max_failures_early_stop() -> None:
    cases = [
        EvalCase(
            id=f"c{i}",
            name=str(i),
            input={},
            expected=ExpectedBehavior(must_contain=["nope"]),
        )
        for i in range(10)
    ]

    async def invoke(_: EvalCase) -> tuple[Any, list[dict[str, Any]]]:
        return "all wrong", []

    runner = EvalRunner(Judge())
    report = await runner.run(
        dataset=make_dataset(*cases),
        invoke=invoke,
        options=EvalRunOptions(max_failures=3, max_concurrency=2),
    )
    assert report.early_stopped is True
    # We can't assert exactly 3 fails — concurrency=2 means up to 2 in
    # flight when stop is set. Bounded above by max_failures + concurrency.
    assert 3 <= report.aggregate.fail_count <= 5


@pytest.mark.asyncio
async def test_timeout_marks_fail() -> None:
    case = EvalCase(id="c1", name="hang", input={}, expected=ExpectedBehavior())

    async def invoke(_: EvalCase) -> tuple[Any, list[dict[str, Any]]]:
        await asyncio.sleep(5)
        return "won't get here", []

    runner = EvalRunner(Judge())
    report = await runner.run(
        dataset=make_dataset(case),
        invoke=invoke,
        options=EvalRunOptions(per_case_timeout_seconds=0.05),
    )
    assert report.aggregate.fail_count == 1
    assert "timeout" in report.results[0].reasons[0]


@pytest.mark.asyncio
async def test_llm_judge_pass_and_fail() -> None:
    # Stub LLM — returns a high score for "good", low for "bad".
    async def fake_llm(prompt: str) -> str:
        if "good output" in prompt:
            return "score: 0.92\nMatches the rubric cleanly."
        return "score: 0.10\nMisses the key requirement."

    judge = Judge(llm_judge=LLMJudge(call_llm=fake_llm))
    good = EvalCase(
        id="c1",
        name="good",
        input={},
        expected=ExpectedBehavior(rubric="Be polite and accurate."),
    )
    bad = EvalCase(
        id="c2",
        name="bad",
        input={},
        expected=ExpectedBehavior(rubric="Be polite and accurate."),
    )

    async def invoke(case: EvalCase) -> tuple[Any, list[dict[str, Any]]]:
        return "good output" if case.id == "c1" else "bad output", []

    runner = EvalRunner(judge)
    report = await runner.run(dataset=make_dataset(good, bad), invoke=invoke)
    by_id = {r.case_id: r for r in report.results}
    assert by_id["c1"].verdict is Verdict.PASS
    assert by_id["c1"].score == pytest.approx(0.92, abs=0.01)
    assert by_id["c2"].verdict is Verdict.FAIL


def test_dataset_fingerprint_is_order_independent() -> None:
    a = make_dataset(
        EvalCase(id="a", name="a", input={"x": 1}, expected=ExpectedBehavior()),
        EvalCase(id="b", name="b", input={"y": 2}, expected=ExpectedBehavior()),
    )
    b = make_dataset(
        EvalCase(id="b", name="b", input={"y": 2}, expected=ExpectedBehavior()),
        EvalCase(id="a", name="a", input={"x": 1}, expected=ExpectedBehavior()),
    )
    assert a.fingerprint == b.fingerprint


def test_report_diff_detects_regression() -> None:
    case = EvalCase(id="c1", name="x", input={}, expected=ExpectedBehavior())
    dataset = make_dataset(case)
    baseline = Report.empty(
        dataset_id=dataset.id,
        dataset_version=dataset.version,
        dataset_fingerprint=dataset.fingerprint,
        agent_fingerprint="v1",
    )
    # Baseline: c1 passed.
    from app.evals.judge import CaseResult, AggregateVerdict
    baseline.results.append(CaseResult(case_id="c1", verdict=Verdict.PASS))
    baseline.aggregate = AggregateVerdict(
        pass_count=1, fail_count=0, flag_count=0,
        pass_rate=1.0, fail_ids=[], flag_ids=[],
    )

    # Current: c1 failed → regression.
    current = Report.empty(
        dataset_id=dataset.id,
        dataset_version=dataset.version,
        dataset_fingerprint=dataset.fingerprint,
        agent_fingerprint="v2",
    )
    current.results.append(CaseResult(case_id="c1", verdict=Verdict.FAIL, reasons=["bad"]))
    current.aggregate = AggregateVerdict(
        pass_count=0, fail_count=1, flag_count=0,
        pass_rate=0.0, fail_ids=["c1"], flag_ids=[],
    )

    delta = current.diff(baseline)
    assert delta.regressed is True
    assert delta.newly_failing == ["c1"]
    assert delta.pass_rate_delta == -1.0
