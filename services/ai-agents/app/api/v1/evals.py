"""FastAPI route — kicks off an eval run.

The control plane creates the eval row + uploads the dataset, then
POSTs here to actually execute. We stream the report back as the
response body (it's small, even a 500-case run is a few hundred KB).

The route delegates the real work to :mod:`app.evals` — keeping the
HTTP layer thin makes it easy to invoke the runner from a CLI / cron /
notebook as well.
"""
from __future__ import annotations

import logging
from typing import Any

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel

from app.agents.runtime import AgentRuntime
from app.evals import (
    Dataset,
    EvalRunner,
    EvalRunOptions,
    Judge,
)

log = logging.getLogger(__name__)
router = APIRouter()


class RunRequest(BaseModel):
    agent_id: str
    tenant_id: str
    project_id: str
    # The dataset is shipped inline so we don't need a second round trip
    # to S3 — datasets are small and the control plane has them in hand.
    dataset: dict
    # Optional baseline report to diff against.
    baseline: dict | None = None
    # Runner knobs.
    max_concurrency: int = 4
    per_case_timeout_seconds: float = 60.0
    max_failures: int | None = None
    only_tags: list[str] | None = None


@router.post("/runs")
async def run(req: RunRequest, request: Request) -> dict[str, Any]:
    try:
        dataset = Dataset.from_dict(req.dataset)
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=400, detail=f"invalid dataset: {exc}") from exc

    runtime = AgentRuntime()
    runtime._app = request.app  # noqa: SLF001 — same shim runtime.py uses

    # The runner expects an async ``invoke(case)`` that returns
    # ``(output, steps)``. We wrap the real AgentRuntime.invoke so each
    # case becomes a fresh AgentRun row and the step trace is what the
    # judge inspects.
    async def invoke_case(case):
        rid = await runtime.invoke(
            agent_id=req.agent_id,
            tenant_id=req.tenant_id,
            project_id=req.project_id,
            conversation_id=None,
            input_payload=case.input,
            trigger_source=f"eval:{dataset.id}",
            run_id=None,
            trace_id=None,
        )
        pool = request.app.state.pg
        row = await pool.fetchrow(
            """
            SELECT output_json, status::text AS status,
                   COALESCE(error_message, '') AS error_message
            FROM agent_runs WHERE id = $1
            """,
            rid,
        )
        steps_rows = await pool.fetch(
            """
            SELECT kind::text AS kind, tool, input_json, output_json, latency_ms
            FROM agent_run_steps
            WHERE run_id = $1 ORDER BY started_at ASC
            """,
            rid,
        )
        if row is None or row["status"] != "COMPLETED":
            # Surface as an empty output + a single error step so the
            # judge can match it against any expected error.
            return (
                {"error": row["error_message"] if row else "agent_run missing"},
                [{"kind": "error", "tool": None, "input_json": None, "output_json": None}],
            )
        steps = [
            {
                "kind": s["kind"],
                "tool": s["tool"],
                "input": s["input_json"],
                "output": s["output_json"],
                "latency_ms": s["latency_ms"],
            }
            for s in steps_rows
        ]
        return row["output_json"], steps

    runner = EvalRunner(Judge())
    report = await runner.run(
        dataset=dataset,
        invoke=invoke_case,
        options=EvalRunOptions(
            max_concurrency=req.max_concurrency,
            per_case_timeout_seconds=req.per_case_timeout_seconds,
            max_failures=req.max_failures,
            only_tags=req.only_tags,
        ),
        agent_fingerprint=req.agent_id,  # control plane fills the real fingerprint
    )

    response: dict[str, Any] = {
        "report": report.to_dict(),
        "summary": report.summary_line(),
    }
    if req.baseline:
        try:
            from .evals_baseline import baseline_from_dict
            base = baseline_from_dict(req.baseline)
            response["delta"] = report.diff(base).to_dict()
        except Exception as exc:  # noqa: BLE001
            log.warning("diff against baseline failed: %s", exc)
            response["delta"] = None
    return response
