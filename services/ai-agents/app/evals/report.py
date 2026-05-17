"""Report shape — what the runner returns and the control plane persists.

The report has two consumers:

1. The eval controller in the control plane stores it row-by-row in
   ``agent_eval_reports`` and surfaces summary metrics on the agent
   detail page.

2. The PR comment bot: when an agent's prompt or graph changes, the
   bot runs the suite against the new + old version and posts a diff
   inline on the PR. ``RegressionDelta`` is the diff shape.
"""
from __future__ import annotations

import json
import time
from dataclasses import dataclass, field, asdict
from typing import Any

from .judge import AggregateVerdict, CaseResult, Verdict


@dataclass
class RegressionDelta:
    """Diff between two reports — surfaced on PRs."""

    # Cases that flipped PASS → FAIL.
    newly_failing: list[str]
    # Cases that flipped FAIL → PASS.
    newly_passing: list[str]
    # Pass-rate change in absolute percentage points (positive = improvement).
    pass_rate_delta: float
    # New flags that didn't exist on the baseline run.
    new_flags: list[str]

    @property
    def regressed(self) -> bool:
        return len(self.newly_failing) > 0 or self.pass_rate_delta < -0.01

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class Report:
    dataset_id: str
    dataset_version: int
    dataset_fingerprint: str
    agent_fingerprint: str
    results: list[CaseResult]
    aggregate: AggregateVerdict
    early_stopped: bool = False
    generated_at: float = field(default_factory=lambda: time.time())

    @classmethod
    def empty(
        cls,
        *,
        dataset_id: str,
        dataset_version: int,
        dataset_fingerprint: str,
        agent_fingerprint: str,
    ) -> "Report":
        return cls(
            dataset_id=dataset_id,
            dataset_version=dataset_version,
            dataset_fingerprint=dataset_fingerprint,
            agent_fingerprint=agent_fingerprint,
            results=[],
            aggregate=AggregateVerdict(
                pass_count=0, fail_count=0, flag_count=0,
                pass_rate=1.0, fail_ids=[], flag_ids=[],
            ),
        )

    # ---------- diff ----------------------------------------------------

    def diff(self, baseline: "Report") -> RegressionDelta:
        baseline_by_id = {r.case_id: r for r in baseline.results}
        newly_failing: list[str] = []
        newly_passing: list[str] = []
        new_flags: list[str] = []

        for r in self.results:
            prev = baseline_by_id.get(r.case_id)
            if prev is None:
                # New case — only count as "newly failing" if it failed.
                if r.verdict is Verdict.FAIL:
                    newly_failing.append(r.case_id)
                continue
            if r.verdict is Verdict.FAIL and prev.verdict is not Verdict.FAIL:
                newly_failing.append(r.case_id)
            elif r.verdict is Verdict.PASS and prev.verdict is Verdict.FAIL:
                newly_passing.append(r.case_id)
            if r.verdict is Verdict.FLAG and prev.verdict is not Verdict.FLAG:
                new_flags.append(r.case_id)

        pass_rate_delta = self.aggregate.pass_rate - baseline.aggregate.pass_rate
        return RegressionDelta(
            newly_failing=sorted(newly_failing),
            newly_passing=sorted(newly_passing),
            pass_rate_delta=round(pass_rate_delta, 4),
            new_flags=sorted(new_flags),
        )

    # ---------- serialization ------------------------------------------

    def to_dict(self) -> dict[str, Any]:
        return {
            "dataset_id": self.dataset_id,
            "dataset_version": self.dataset_version,
            "dataset_fingerprint": self.dataset_fingerprint,
            "agent_fingerprint": self.agent_fingerprint,
            "generated_at": self.generated_at,
            "early_stopped": self.early_stopped,
            "aggregate": asdict(self.aggregate),
            "results": [
                {
                    "case_id": r.case_id,
                    "verdict": r.verdict.value,
                    "reasons": r.reasons,
                    "latency_ms": r.latency_ms,
                    "tool_calls": r.tool_calls,
                    "score": r.score,
                }
                for r in self.results
            ],
        }

    def to_json(self, *, indent: int | None = None) -> str:
        return json.dumps(self.to_dict(), indent=indent, ensure_ascii=False)

    # ---------- summary -----------------------------------------------

    def summary_line(self) -> str:
        """One-line summary for log + PR comment headers."""
        a = self.aggregate
        return (
            f"eval {self.dataset_id}@v{self.dataset_version} "
            f"({self.dataset_fingerprint}): "
            f"{a.pass_count} pass · {a.fail_count} fail · {a.flag_count} flag "
            f"({a.pass_rate * 100:.1f}% pass rate)"
            f"{' [early-stopped]' if self.early_stopped else ''}"
        )
