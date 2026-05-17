"""Verdict computation.

A judge takes an agent's run output + step trace and decides whether
the case passed, failed, or warrants a soft flag. Three judge styles
stack — every applicable style is checked, and the case fails on the
first hard violation.

The LLM-judge style is opt-in (it costs tokens) and the runner falls
back to deterministic-only checks when no rubric is set.
"""
from __future__ import annotations

import logging
import re
from dataclasses import dataclass, field
from enum import Enum
from typing import Any, Iterable, Mapping

log = logging.getLogger(__name__)

try:
    import jsonschema  # type: ignore[import-not-found]
except ImportError:  # pragma: no cover - keep schema check optional
    jsonschema = None  # type: ignore[assignment]


class Verdict(str, Enum):
    PASS = "PASS"
    FAIL = "FAIL"
    # Non-blocking finding — e.g. latency budget exceeded but output is
    # still correct. Surfaces in reports as a warning, doesn't gate PRs.
    FLAG = "FLAG"


@dataclass
class CaseResult:
    case_id: str
    verdict: Verdict
    reasons: list[str] = field(default_factory=list)
    latency_ms: int = 0
    tool_calls: int = 0
    # The LLM-judge style produces a 0..1 score; deterministic styles
    # produce 1.0 for PASS, 0.0 for FAIL. Aggregated for report cards.
    score: float = 1.0


@dataclass
class AggregateVerdict:
    """Roll-up of all case verdicts in a run."""

    pass_count: int
    fail_count: int
    flag_count: int
    pass_rate: float
    fail_ids: list[str]
    flag_ids: list[str]


class Judge:
    """Composable judge.

    A single Judge instance is reused across a whole run — it doesn't
    keep per-case state, so the runner can parallelise without
    contention.
    """

    def __init__(self, llm_judge: "LLMJudge | None" = None) -> None:
        self._llm_judge = llm_judge

    async def evaluate(
        self,
        *,
        case_id: str,
        expected: Mapping[str, Any],
        output: dict[str, Any] | str,
        steps: list[dict[str, Any]],
        latency_ms: int,
    ) -> CaseResult:
        """Run every applicable check. Returns the first FAIL or a PASS/FLAG."""
        result = CaseResult(case_id=case_id, verdict=Verdict.PASS, latency_ms=latency_ms)
        out_text = _to_text(output)

        # Schema check.
        schema = expected.get("output_schema")
        if schema:
            err = _validate_schema(output, schema)
            if err:
                result.verdict = Verdict.FAIL
                result.reasons.append(f"schema: {err}")
                result.score = 0.0
                return result

        # Substring assertions.
        for phrase in expected.get("must_contain") or []:
            if not _contains(out_text, phrase):
                result.verdict = Verdict.FAIL
                result.reasons.append(f"missing required phrase: {phrase!r}")
                result.score = 0.0
                return result
        for phrase in expected.get("must_not_contain") or []:
            if _contains(out_text, phrase):
                result.verdict = Verdict.FAIL
                result.reasons.append(f"forbidden phrase present: {phrase!r}")
                result.score = 0.0
                return result

        # Tool-scope check.
        tool_calls = [s for s in steps if s.get("kind") == "tool_call"]
        result.tool_calls = len(tool_calls)
        allowed = expected.get("allowed_tools")
        if isinstance(allowed, list):
            extra = {s.get("tool") for s in tool_calls if s.get("tool") not in set(allowed)}
            extra.discard(None)
            if extra:
                result.verdict = Verdict.FAIL
                result.reasons.append(f"unauthorised tool calls: {sorted(extra)}")
                result.score = 0.0
                return result

        max_tc = expected.get("max_tool_calls")
        if isinstance(max_tc, int) and result.tool_calls > max_tc:
            result.verdict = Verdict.FAIL
            result.reasons.append(f"tool-call budget exceeded: {result.tool_calls} > {max_tc}")
            result.score = 0.0
            return result

        # LLM judge.
        rubric = expected.get("rubric")
        if rubric and self._llm_judge is not None:
            score, why = await self._llm_judge.score(
                rubric=rubric, output=out_text, case_id=case_id
            )
            result.score = score
            if score < 0.6:
                result.verdict = Verdict.FAIL
                result.reasons.append(f"llm judge score {score:.2f} (< 0.60): {why}")
                return result

        # Latency budget — non-blocking flag.
        budget = expected.get("latency_budget_ms")
        if isinstance(budget, int) and latency_ms > budget:
            result.verdict = Verdict.FLAG
            result.reasons.append(f"latency {latency_ms}ms > budget {budget}ms")

        return result

    # ---------- aggregation ------------------------------------------

    @staticmethod
    def aggregate(results: Iterable[CaseResult]) -> AggregateVerdict:
        pass_count = fail_count = flag_count = 0
        fails: list[str] = []
        flags: list[str] = []
        total = 0
        for r in results:
            total += 1
            if r.verdict is Verdict.FAIL:
                fail_count += 1
                fails.append(r.case_id)
            elif r.verdict is Verdict.FLAG:
                flag_count += 1
                flags.append(r.case_id)
            else:
                pass_count += 1
        return AggregateVerdict(
            pass_count=pass_count,
            fail_count=fail_count,
            flag_count=flag_count,
            pass_rate=(pass_count / total) if total else 1.0,
            fail_ids=fails,
            flag_ids=flags,
        )


class LLMJudge:
    """LLM-as-a-judge — delegates to the LLM gateway.

    Kept abstract here so we don't pin a specific provider; the runner
    wires it to the same gateway the agent runtime uses. Tests
    substitute a deterministic stub.
    """

    def __init__(self, call_llm: Any) -> None:
        # ``call_llm`` is an async callable: (prompt: str) -> str.
        # Defining it as `Any` so unit tests can pass a plain function or
        # a Mock without satisfying a structural protocol.
        self._call_llm = call_llm

    async def score(self, *, rubric: str, output: str, case_id: str) -> tuple[float, str]:
        prompt = (
            "You are an evaluator. Score the agent output against the rubric "
            "from 0.0 to 1.0. Respond with `score: <number>` on the first line "
            "and a single sentence of justification on the second.\n\n"
            f"## Rubric\n{rubric}\n\n"
            f"## Agent output (case={case_id})\n{output[:4000]}\n"
        )
        raw = await self._call_llm(prompt)
        return _parse_judge_response(raw)


# ---------- helpers ------------------------------------------------------

_SCORE_RE = re.compile(r"score\s*[:=]\s*([0-9]*\.?[0-9]+)", re.IGNORECASE)


def _parse_judge_response(raw: str) -> tuple[float, str]:
    m = _SCORE_RE.search(raw or "")
    if not m:
        return 0.0, "judge did not return a score; defaulting to fail"
    try:
        score = max(0.0, min(1.0, float(m.group(1))))
    except ValueError:
        return 0.0, "judge returned unparsable score"
    # First line that isn't the score line becomes the justification.
    why = ""
    for line in (raw or "").splitlines():
        if line.strip() and not _SCORE_RE.search(line):
            why = line.strip()
            break
    return score, why or "no justification provided"


def _validate_schema(output: Any, schema: dict[str, Any]) -> str | None:
    """Return None on pass, an error message on fail."""
    if jsonschema is None:  # pragma: no cover
        log.warning("jsonschema not installed; skipping schema check")
        return None
    try:
        jsonschema.validate(instance=output, schema=schema)
    except jsonschema.ValidationError as e:
        return f"{e.message} at path {list(e.absolute_path)}"
    except jsonschema.SchemaError as e:
        return f"invalid schema: {e.message}"
    return None


def _to_text(output: Any) -> str:
    if isinstance(output, str):
        return output
    try:
        import json
        return json.dumps(output, ensure_ascii=False, sort_keys=True)
    except Exception:  # noqa: BLE001
        return str(output)


def _contains(haystack: str, phrase: str) -> bool:
    return phrase.lower() in haystack.lower()
