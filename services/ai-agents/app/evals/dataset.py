"""Eval dataset model.

Stored as a single JSON file per dataset version inside the tenant's
project; the control plane uploads, the AI plane reads. Versioned so
the PR review surface can diff dataset changes alongside prompt
changes.
"""
from __future__ import annotations

import hashlib
import json
import logging
from dataclasses import dataclass, field, asdict
from typing import Any, Iterable

log = logging.getLogger(__name__)


@dataclass
class ExpectedBehavior:
    """Per-case assertions the judge evaluates.

    Each field is optional. A case with *no* expectations only checks
    that the run completes — useful as a smoke test against
    catastrophic regressions (crashes, infinite loops).
    """

    # Output must match this JSON schema. Validated with `jsonschema`.
    output_schema: dict[str, Any] | None = None
    # Output must contain every phrase (case-insensitive substring match).
    must_contain: list[str] = field(default_factory=list)
    # Output must NOT contain any of these phrases.
    must_not_contain: list[str] = field(default_factory=list)
    # Tools the agent is permitted to call during this case. An empty
    # list means *no constraint*; a list of tool names blocks anything
    # outside the set.
    allowed_tools: list[str] | None = None
    # LLM-judge rubric — plain English the judge model evaluates the
    # output against. Used only when the judge style is ``llm``.
    rubric: str | None = None
    # Hard cap on tool calls. Catches infinite loops + prompt regressions
    # that send the agent off-rails through hundreds of tool calls.
    max_tool_calls: int | None = None
    # p95 latency budget in milliseconds. Run is flagged (not failed) when
    # exceeded — surfaces perf regressions without making them blocking.
    latency_budget_ms: int | None = None


@dataclass
class EvalCase:
    """One test case in the dataset."""

    id: str
    # Operator-friendly label for the report UI.
    name: str
    # Trigger payload — same shape the agent runtime receives when
    # invoked in production.
    input: dict[str, Any]
    expected: ExpectedBehavior = field(default_factory=ExpectedBehavior)
    # Optional reference trace from a prior known-good run. Used for
    # diff-style regression detection in addition to assertions.
    golden_trace: list[dict[str, Any]] | None = None
    # Operator tags (e.g. "billing", "abuse", "regression-2026-02").
    tags: list[str] = field(default_factory=list)


@dataclass
class Dataset:
    """Versioned dataset.

    ``version`` is an integer that the control plane bumps on every
    edit. ``fingerprint`` is a deterministic hash of the cases so the
    runner can attribute a report to a specific dataset state even when
    the version number lags.
    """

    id: str
    name: str
    version: int
    cases: list[EvalCase]
    created_at: str = ""  # ISO-8601 set on persist; runner doesn't need it
    description: str = ""

    @property
    def fingerprint(self) -> str:
        """sha256 of the cases — stable across Python dict ordering."""
        payload = json.dumps(
            [
                {
                    "id": c.id,
                    "input": _canon(c.input),
                    "expected": _canon(asdict(c.expected)),
                    "tags": sorted(c.tags),
                }
                for c in sorted(self.cases, key=lambda c: c.id)
            ],
            sort_keys=True,
            ensure_ascii=False,
            separators=(",", ":"),
        )
        return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:16]

    # ---------- (de)serialization -------------------------------------

    @classmethod
    def from_dict(cls, doc: dict[str, Any]) -> "Dataset":
        cases = [
            EvalCase(
                id=str(c["id"]),
                name=c.get("name") or c["id"],
                input=c.get("input") or {},
                expected=_expected_from_dict(c.get("expected") or {}),
                golden_trace=c.get("golden_trace"),
                tags=list(c.get("tags") or []),
            )
            for c in doc.get("cases") or []
        ]
        return cls(
            id=str(doc["id"]),
            name=doc.get("name") or doc["id"],
            version=int(doc.get("version") or 1),
            cases=cases,
            created_at=str(doc.get("created_at") or ""),
            description=str(doc.get("description") or ""),
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "version": self.version,
            "description": self.description,
            "fingerprint": self.fingerprint,
            "cases": [
                {
                    "id": c.id,
                    "name": c.name,
                    "input": c.input,
                    "expected": asdict(c.expected),
                    "golden_trace": c.golden_trace,
                    "tags": c.tags,
                }
                for c in self.cases
            ],
        }

    # ---------- iteration --------------------------------------------

    def filter_tags(self, tags: Iterable[str]) -> "Dataset":
        """Return a derived dataset with only cases that have all `tags`."""
        wanted = set(tags)
        if not wanted:
            return self
        return Dataset(
            id=self.id,
            name=f"{self.name} [filtered: {','.join(sorted(wanted))}]",
            version=self.version,
            cases=[c for c in self.cases if wanted.issubset(c.tags)],
            description=self.description,
        )


def _expected_from_dict(d: dict[str, Any]) -> ExpectedBehavior:
    return ExpectedBehavior(
        output_schema=d.get("output_schema"),
        must_contain=list(d.get("must_contain") or []),
        must_not_contain=list(d.get("must_not_contain") or []),
        allowed_tools=d.get("allowed_tools"),
        rubric=d.get("rubric"),
        max_tool_calls=d.get("max_tool_calls"),
        latency_budget_ms=d.get("latency_budget_ms"),
    )


def _canon(v: Any) -> Any:
    """Recursively sort dict keys so fingerprints are stable."""
    if isinstance(v, dict):
        return {k: _canon(v[k]) for k in sorted(v)}
    if isinstance(v, list):
        return [_canon(x) for x in v]
    return v
