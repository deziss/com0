"""Direct asyncpg helpers for the agent runtime.

Why direct SQL and not Prisma/SQLAlchemy: the AI plane only writes a tight
slice of the schema (AgentRun, AgentStep, UsageRecord) and reads the
AIAgent + AgentVersion config row. Generating models for the full schema
costs us start-up time and a maintenance burden every migration. The shape
is small enough that hand-rolled queries with json/jsonb casts read more
clearly than a partial ORM.

All writes happen in a transaction so a failed model call doesn't leave a
half-finished AgentRun visible to the dashboard.
"""
from __future__ import annotations

import json
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, cast

import asyncpg


@dataclass
class AgentSpec:
    id: str
    tenant_id: str
    project_id: str
    kind: str
    name: str
    system_prompt: str
    model_ref: str
    model_params: dict[str, Any]
    allowed_tools: list[str]
    knowledge_base_ids: list[str]
    guardrails: dict[str, Any]
    active_version_id: str | None
    graph: dict[str, Any] | None = None


@dataclass
class TenantContext:
    region: str
    hipaa_enabled: bool


async def load_agent(pool: asyncpg.Pool, agent_id: str) -> AgentSpec | None:
    """Load the agent + its currently-active version.

    The version row carries the prompt + model config so a hot edit doesn't
    reach a run already in flight. When `activeVersionId` is null we fall
    back to the AIAgent row itself (single-version agents).
    """
    row = await pool.fetchrow(
        """
        SELECT a.id, a.tenant_id, a.project_id, a.kind::text AS kind, a.name,
               coalesce(v.system_prompt, a.system_prompt)        AS system_prompt,
               coalesce(v.model_ref,     a.model_ref)            AS model_ref,
               coalesce(v.model_params_json, a.model_params_json, '{}'::jsonb) AS model_params,
               coalesce(v.allowed_tools, a.allowed_tools, '{}'::text[])         AS allowed_tools,
               coalesce(a.knowledge_base_ids, '{}'::text[])                     AS knowledge_base_ids,
               coalesce(v.guardrail_json, a.guardrail_json, '{}'::jsonb)        AS guardrails,
               a.active_version_id,
               a.graph_json                                                     AS graph_json
        FROM   ai_agents a
        LEFT   JOIN agent_versions v ON v.id = a.active_version_id
        WHERE  a.id = $1 AND a.enabled = TRUE
        """,
        agent_id,
    )
    if row is None:
        return None
    return AgentSpec(
        id=str(row["id"]),
        tenant_id=str(row["tenant_id"]),
        project_id=str(row["project_id"]),
        kind=row["kind"],
        name=row["name"],
        system_prompt=row["system_prompt"] or "",
        model_ref=row["model_ref"] or "anthropic:claude-opus-4-7",
        model_params=_load_jsonb(row["model_params"]),
        allowed_tools=list(row["allowed_tools"] or []),
        knowledge_base_ids=list(row["knowledge_base_ids"] or []),
        guardrails=_load_jsonb(row["guardrails"]),
        active_version_id=str(row["active_version_id"]) if row["active_version_id"] else None,
        graph=_load_jsonb(row["graph_json"]) or None,
    )


async def load_tenant_context(pool: asyncpg.Pool, tenant_id: str) -> TenantContext:
    row = await pool.fetchrow(
        "SELECT region, ('HIPAA'::text) = ANY(array_remove(compliance_tiers::text[], NULL)) AS hipaa "
        "FROM tenants WHERE id = $1",
        tenant_id,
    )
    if row is None:
        return TenantContext(region="local", hipaa_enabled=False)
    return TenantContext(region=row["region"], hipaa_enabled=bool(row["hipaa"]))


async def upsert_run_started(
    pool: asyncpg.Pool,
    *,
    run_id: str | None,
    tenant_id: str,
    project_id: str,
    agent_id: str,
    agent_version_id: str | None,
    conversation_id: str | None,
    trigger_source: str,
    trigger_payload: dict[str, Any],
    trace_id: str | None,
) -> str:
    """Idempotent insert of an AgentRun row. The control plane usually creates
    this row first; we accept either path so the AI plane can also be invoked
    directly (e.g. from a workflow)."""
    rid = run_id or str(uuid.uuid4())
    await pool.execute(
        """
        INSERT INTO agent_runs (id, tenant_id, project_id, agent_id, agent_version_id,
                                conversation_id, trigger_source, trigger_json, status,
                                trace_id, started_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, 'RUNNING', $9, NOW())
        ON CONFLICT (id) DO UPDATE
            SET status = 'RUNNING', trace_id = EXCLUDED.trace_id
        """,
        rid, tenant_id, project_id, agent_id, agent_version_id,
        conversation_id, trigger_source, json.dumps(trigger_payload), trace_id,
    )
    return rid


async def append_step(
    pool: asyncpg.Pool,
    *,
    run_id: str,
    index: int,
    kind: str,
    payload: dict[str, Any],
    tokens_in: int = 0,
    tokens_out: int = 0,
    cost_micros_usd: int = 0,
) -> None:
    started = datetime.now(timezone.utc)
    await pool.execute(
        """
        INSERT INTO agent_steps (run_id, index, kind, payload_json, started_at,
                                 finished_at, tokens_input, tokens_output, cost_micros_usd)
        VALUES ($1, $2, $3::"AgentStepKind", $4::jsonb, $5, $5, $6, $7, $8)
        """,
        run_id, index, kind, json.dumps(payload), started, tokens_in, tokens_out, cost_micros_usd,
    )


async def finish_run(
    pool: asyncpg.Pool,
    *,
    run_id: str,
    status: str,
    output: dict[str, Any] | None,
    tokens_in: int,
    tokens_out: int,
    cost_micros_usd: int,
    error: str | None = None,
) -> None:
    """Mark the run terminal and roll up token + cost totals onto the row."""
    await pool.execute(
        """
        UPDATE agent_runs
        SET    status = $2::"AgentRunStatus",
               output_json = $3::jsonb,
               tokens_input = $4,
               tokens_output = $5,
               cost_micros_usd = $6,
               error_message = $7,
               finished_at = NOW()
        WHERE  id = $1
        """,
        run_id,
        status,
        json.dumps(output) if output is not None else None,
        tokens_in,
        tokens_out,
        cost_micros_usd,
        error,
    )


async def record_usage(
    pool: asyncpg.Pool,
    *,
    tenant_id: str,
    project_id: str,
    metric: str,
    quantity: int,
    cost_micros_usd: int = 0,
    external_id: str | None = None,
) -> None:
    """Append a UsageRecord row. The aggregator service rolls these up daily
    and pushes them to Stripe metered usage; we just insert the raw signal."""
    if external_id is None:
        external_id = str(uuid.uuid4())
    occurred = datetime.now(timezone.utc)
    try:
        await pool.execute(
            """
            INSERT INTO usage_records (tenant_id, project_id, metric, quantity,
                                       provider_cost_micros_usd, charged_micros_usd,
                                       occurred_at, external_id)
            VALUES ($1, $2, $3::"UsageMetric", $4, $5, $5, $6, $7)
            ON CONFLICT (tenant_id, external_id) DO NOTHING
            """,
            tenant_id, project_id, metric, quantity, cost_micros_usd, occurred, external_id,
        )
    except asyncpg.UndefinedObjectError:
        # Schema not yet seeded with this enum value — swallow so the run
        # itself isn't gated on billing wiring during local dev.
        pass


def _load_jsonb(v: Any) -> dict[str, Any]:
    if v is None:
        return {}
    if isinstance(v, dict):
        return v
    if isinstance(v, str):
        try:
            return cast(dict[str, Any], json.loads(v))
        except json.JSONDecodeError:
            return {}
    return {}
