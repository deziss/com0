"""Agent runtime endpoints — invoke an agent, fetch a run."""
from __future__ import annotations

import json

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field

from app.agents.runtime import AgentRuntime
from app.db import agent_repo

router = APIRouter()
_runtime = AgentRuntime()


class InvokeRequest(BaseModel):
    agent_id: str
    tenant_id: str
    project_id: str
    conversation_id: str | None = None
    input: dict
    trigger_source: str = "api"
    # When the control plane already created the AgentRun row, it sends the
    # id here so we attach to it instead of creating a fresh one.
    run_id: str | None = Field(default=None, alias="runId")


@router.post("/invoke")
async def invoke(req: InvokeRequest, request: Request) -> dict:
    # Bind the runtime to *this* app so it can read the asyncpg pool.
    _runtime._app = request.app  # noqa: SLF001
    trace_id = request.headers.get("traceparent")
    rid = await _runtime.invoke(
        agent_id=req.agent_id,
        tenant_id=req.tenant_id,
        project_id=req.project_id,
        conversation_id=req.conversation_id,
        input_payload=req.input,
        trigger_source=req.trigger_source,
        run_id=req.run_id,
        trace_id=trace_id,
    )
    return {"runId": rid}


class ResumeRequest(BaseModel):
    text: str
    trigger_source: str = "human_resume"


@router.post("/runs/{run_id}/resume")
async def resume_run(run_id: str, req: ResumeRequest, request: Request) -> dict:
    """Resume an AWAITING_HUMAN run with human-supplied text.

    Loads the saved conversation history from the paused run, appends the
    human message, and invokes a fresh run continuing from that state.
    The original run ID is preserved in the response for audit linkage.
    """
    pool = request.app.state.pg
    row = await pool.fetchrow(
        """
        SELECT id, tenant_id, project_id, agent_id, conversation_id,
               status::text AS status, output_json
        FROM   agent_runs WHERE id = $1
        """,
        run_id,
    )
    if row is None:
        raise HTTPException(404, "run not found")
    if row["status"] != "AWAITING_HUMAN":
        raise HTTPException(409, f"run is not AWAITING_HUMAN (current: {row['status']})")
    output = row["output_json"] or {}
    if isinstance(output, str):
        output = json.loads(output)
    history: list[dict] = list(output.get("conversationHistory") or [])
    if not history:
        raise HTTPException(422, "run has no saved conversation history; cannot resume")
    history.append({"role": "user", "content": req.text})
    _runtime._app = request.app  # noqa: SLF001
    rid = await _runtime.invoke(
        agent_id=str(row["agent_id"]),
        tenant_id=str(row["tenant_id"]),
        project_id=str(row["project_id"]),
        conversation_id=str(row["conversation_id"]) if row["conversation_id"] else None,
        input_payload={"text": req.text},
        trigger_source=req.trigger_source,
        resume_history=history,
    )
    return {"runId": rid, "resumedFrom": run_id}


@router.get("/runs/{run_id}")
async def get_run(run_id: str, request: Request) -> dict:
    pool = request.app.state.pg
    row = await pool.fetchrow(
        """
        SELECT id, tenant_id, project_id, agent_id, status::text AS status,
               tokens_input, tokens_output, cost_micros_usd,
               started_at, finished_at, output_json, error_message
        FROM   agent_runs WHERE id = $1
        """,
        run_id,
    )
    if row is None:
        raise HTTPException(404, "run not found")
    return {
        "id": str(row["id"]),
        "tenantId": str(row["tenant_id"]),
        "projectId": str(row["project_id"]),
        "agentId": str(row["agent_id"]),
        "status": row["status"],
        "tokensInput": row["tokens_input"],
        "tokensOutput": row["tokens_output"],
        "costMicrosUsd": int(row["cost_micros_usd"] or 0),
        "startedAt": row["started_at"].isoformat() if row["started_at"] else None,
        "finishedAt": row["finished_at"].isoformat() if row["finished_at"] else None,
        "output": row["output_json"],
        "error": row["error_message"],
    }
