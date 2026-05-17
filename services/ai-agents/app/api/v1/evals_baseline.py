"""Helpers for re-hydrating a previously-emitted Report from its JSON
dict form. Lives in the API package because that's where the wire
shape is defined; the evals package shouldn't import from api.

Kept tiny on purpose — Report.to_dict / from_dict round-trip is a
pure data move, no validation beyond what Pydantic gives us.
"""
from __future__ import annotations

from typing import Any

from app.evals.judge import AggregateVerdict, CaseResult, Verdict
from app.evals.report import Report


def baseline_from_dict(doc: dict[str, Any]) -> Report:
    agg = doc.get("aggregate") or {}
    aggregate = AggregateVerdict(
        pass_count=int(agg.get("pass_count") or 0),
        fail_count=int(agg.get("fail_count") or 0),
        flag_count=int(agg.get("flag_count") or 0),
        pass_rate=float(agg.get("pass_rate") or 0.0),
        fail_ids=list(agg.get("fail_ids") or []),
        flag_ids=list(agg.get("flag_ids") or []),
    )
    results = [
        CaseResult(
            case_id=str(r.get("case_id")),
            verdict=Verdict(r.get("verdict") or "PASS"),
            reasons=list(r.get("reasons") or []),
            latency_ms=int(r.get("latency_ms") or 0),
            tool_calls=int(r.get("tool_calls") or 0),
            score=float(r.get("score") or 0.0),
        )
        for r in (doc.get("results") or [])
    ]
    return Report(
        dataset_id=str(doc.get("dataset_id") or ""),
        dataset_version=int(doc.get("dataset_version") or 1),
        dataset_fingerprint=str(doc.get("dataset_fingerprint") or ""),
        agent_fingerprint=str(doc.get("agent_fingerprint") or ""),
        results=results,
        aggregate=aggregate,
        early_stopped=bool(doc.get("early_stopped") or False),
        generated_at=float(doc.get("generated_at") or 0),
    )
