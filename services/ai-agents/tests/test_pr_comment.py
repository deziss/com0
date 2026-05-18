"""Renderer tests for the PR-comment bot. No network — pure string output."""
from __future__ import annotations

from app.evals.judge import AggregateVerdict, CaseResult, Verdict
from app.evals.pr_comment import (
    CommentInputs,
    has_marker,
    marker,
    parse_marker,
    render,
)
from app.evals.report import RegressionDelta, Report


def _report(*, results: list[CaseResult], early=False) -> Report:
    fails = sum(1 for r in results if r.verdict is Verdict.FAIL)
    flags = sum(1 for r in results if r.verdict is Verdict.FLAG)
    passes = len(results) - fails - flags
    return Report(
        dataset_id="smoke",
        dataset_version=1,
        dataset_fingerprint="abc123",
        agent_fingerprint="def456",
        results=results,
        aggregate=AggregateVerdict(
            pass_count=passes, fail_count=fails, flag_count=flags,
            pass_rate=passes / max(len(results), 1),
            fail_ids=[r.case_id for r in results if r.verdict is Verdict.FAIL],
            flag_ids=[r.case_id for r in results if r.verdict is Verdict.FLAG],
        ),
        early_stopped=early,
    )


def _case(cid: str, v: Verdict, *, reasons: list[str] | None = None) -> CaseResult:
    return CaseResult(
        case_id=cid, verdict=v, reasons=reasons or [],
        latency_ms=42, tool_calls=1, score=1.0 if v is Verdict.PASS else 0.0,
    )


def test_marker_roundtrip():
    body = marker("a-1") + "\nbody"
    assert has_marker(body, "a-1") is True
    assert has_marker(body, "other") is False
    assert parse_marker(body) == "a-1"
    assert parse_marker("no marker here") is None


def test_baseline_comment_has_new_emoji():
    r = _report(results=[_case("c1", Verdict.PASS)])
    body = render(r, delta=None, inputs=CommentInputs(agent_id="a", agent_name="Agent"))
    assert "🆕 Eval baseline" in body
    assert "Agent" in body
    assert "100.0%" in body


def test_regressed_comment_lists_newly_failing():
    r = _report(results=[_case("c1", Verdict.FAIL, reasons=["schema mismatch"])])
    delta = RegressionDelta(
        newly_failing=["c1"], newly_passing=[], pass_rate_delta=-0.5, new_flags=[],
    )
    body = render(r, delta=delta, inputs=CommentInputs(agent_id="a", agent_name="A"))
    assert "❌ Eval regressed" in body
    assert "Newly failing" in body
    assert "`c1`" in body
    assert "schema mismatch" in body
    assert "-50.0pp" in body


def test_improved_comment_lists_newly_passing():
    r = _report(results=[_case("c1", Verdict.PASS)])
    delta = RegressionDelta(
        newly_failing=[], newly_passing=["c1"], pass_rate_delta=0.5, new_flags=[],
    )
    body = render(r, delta=delta, inputs=CommentInputs(agent_id="a", agent_name="A"))
    assert "✅ Eval improved" in body
    assert "Newly passing" in body
    assert "+50.0pp" in body


def test_stable_comment_when_no_changes():
    r = _report(results=[_case("c1", Verdict.PASS)])
    delta = RegressionDelta(
        newly_failing=[], newly_passing=[], pass_rate_delta=0.0, new_flags=[],
    )
    body = render(r, delta=delta, inputs=CommentInputs(agent_id="a", agent_name="A"))
    assert "🟢 Eval stable" in body
    assert "No change in verdicts" in body


def test_fail_section_truncates_at_twelve():
    results = [_case(f"c{i}", Verdict.FAIL, reasons=["boom"]) for i in range(15)]
    r = _report(results=results)
    body = render(r, delta=None, inputs=CommentInputs(agent_id="a", agent_name="A"))
    assert "Failing cases (15)" in body
    assert "and 3 more failing" in body


def test_early_stopped_surfaces_in_header():
    r = _report(results=[_case("c1", Verdict.FAIL)], early=True)
    body = render(r, delta=None, inputs=CommentInputs(agent_id="a", agent_name="A"))
    assert "early-stopped" in body


def test_dashboard_url_replaces_dataset_footer():
    r = _report(results=[_case("c1", Verdict.PASS)])
    body = render(
        r, delta=None,
        inputs=CommentInputs(agent_id="a", agent_name="A", dashboard_url="https://x/y"),
    )
    assert "https://x/y" in body
    assert "dataset `smoke`" not in body
