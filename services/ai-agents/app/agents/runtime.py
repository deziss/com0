"""Agent runtime — orchestrates a single AgentRun end-to-end.

Flow:

    1. Load AIAgent + active version (system prompt, model ref, allowed tools,
       guardrail policy) from Postgres.
    2. Resolve allowed tools (built-ins + customer HTTP_OPENAPI / WEBHOOK).
    3. Run the model+tool loop: prompt the LLM with the system prompt + the
       trigger payload, let it call tools, persist each step, until it emits
       a terminal answer or hits the safety budget (max iterations).
    4. Update the AgentRun row terminal — status, totals, output_json — and
       insert a UsageRecord row so the daily aggregator picks it up.

We intentionally don't use LangGraph's full graph API yet — this is the
"linear" loop that covers ~80% of real agents. A graph variant (multi-node,
parallel branches, human-in-the-loop checkpoints) layers on top of the same
persistence + tool primitives in a follow-up.

When an LLM provider is unavailable, the loop fails the run cleanly with
status=FAILED and an error_message — never leaves a run stuck in RUNNING.
"""
from __future__ import annotations

import asyncio
import json
import os
import time
from typing import Any

import httpx
import structlog
from anthropic import AsyncAnthropic
from anthropic._exceptions import AnthropicError
from fastapi import FastAPI

from app.agents.tools.registry import ToolContext, ToolDefinition, load_runtime_tools
from app.core.config import settings
from app.db import agent_repo

log = structlog.get_logger()

# Iteration cap to keep a misbehaving agent from looping forever.
MAX_ITERATIONS = 8


class AgentRuntime:
    """Stateless dispatcher — one instance shared across the AI plane."""

    def __init__(self, app: FastAPI | None = None) -> None:
        self._app = app

    async def invoke(
        self,
        *,
        agent_id: str,
        tenant_id: str,
        project_id: str,
        conversation_id: str | None,
        input_payload: dict,
        trigger_source: str,
        run_id: str | None = None,
        trace_id: str | None = None,
    ) -> str:
        pool = self._pool()
        rid = await agent_repo.upsert_run_started(
            pool,
            run_id=run_id,
            tenant_id=tenant_id,
            project_id=project_id,
            agent_id=agent_id,
            agent_version_id=None,
            conversation_id=conversation_id,
            trigger_source=trigger_source,
            trigger_payload=input_payload,
            trace_id=trace_id,
        )
        log.info("agent run starting", run_id=rid, agent_id=agent_id, source=trigger_source)
        # Run the loop in the background; the caller already got its run id.
        asyncio.create_task(
            self._run_loop(
                run_id=rid,
                agent_id=agent_id,
                tenant_id=tenant_id,
                project_id=project_id,
                conversation_id=conversation_id,
                input_payload=input_payload,
            )
        )
        return rid

    async def _run_loop(
        self,
        *,
        run_id: str,
        agent_id: str,
        tenant_id: str,
        project_id: str,
        conversation_id: str | None,
        input_payload: dict,
    ) -> None:
        pool = self._pool()
        tokens_in = tokens_out = cost_micros = 0
        try:
            agent = await agent_repo.load_agent(pool, agent_id)
            if agent is None:
                await agent_repo.finish_run(
                    pool, run_id=run_id, status="FAILED", output=None,
                    tokens_in=0, tokens_out=0, cost_micros_usd=0,
                    error="agent not found or disabled",
                )
                return

            tools = await load_runtime_tools(pool, project_id, agent.allowed_tools)
            log.info("tools loaded", run_id=run_id, count=len(tools), names=list(tools))

            async with httpx.AsyncClient() as http:
                ctx = ToolContext(
                    pool=pool,
                    tenant_id=tenant_id,
                    project_id=project_id,
                    run_id=run_id,
                    conversation_id=conversation_id,
                    http=http,
                )

                # Step 0: capture the user input so the dashboard timeline shows it.
                step = 0
                await agent_repo.append_step(
                    pool, run_id=run_id, index=step, kind="USER_INPUT",
                    payload={"input": input_payload, "trigger": "api"},
                )
                step += 1

                provider, model_id = _split_model(agent.model_ref)
                history: list[dict[str, Any]] = [
                    {"role": "user", "content": _format_user_input(input_payload)}
                ]

                final: dict[str, Any] | None = None

                for iteration in range(MAX_ITERATIONS):
                    if provider != "anthropic":
                        # Other providers slot in here — keeping the loop concrete
                        # for the most-used provider first.
                        await agent_repo.finish_run(
                            pool, run_id=run_id, status="FAILED", output=None,
                            tokens_in=tokens_in, tokens_out=tokens_out,
                            cost_micros_usd=cost_micros,
                            error=f"provider {provider} not yet wired",
                        )
                        return

                    client = _anthropic_client()
                    started = time.monotonic()
                    try:
                        msg = await client.messages.create(
                            model=model_id,
                            system=agent.system_prompt,
                            messages=history,
                            max_tokens=int(agent.model_params.get("max_tokens", 4096)),
                            temperature=float(agent.model_params.get("temperature", 0.7)),
                            tools=_anthropic_tool_specs(tools),
                        )
                    except AnthropicError as e:
                        await agent_repo.append_step(
                            pool, run_id=run_id, index=step, kind="MODEL_CALL",
                            payload={"error": str(e)[:500]},
                        )
                        raise

                    elapsed_ms = int((time.monotonic() - started) * 1000)
                    in_tok = msg.usage.input_tokens if msg.usage else 0
                    out_tok = msg.usage.output_tokens if msg.usage else 0
                    tokens_in += in_tok
                    tokens_out += out_tok

                    await agent_repo.append_step(
                        pool, run_id=run_id, index=step, kind="MODEL_CALL",
                        payload={
                            "provider": provider,
                            "model": model_id,
                            "iteration": iteration,
                            "elapsedMs": elapsed_ms,
                            "stopReason": msg.stop_reason,
                        },
                        tokens_in=in_tok, tokens_out=out_tok,
                    )
                    step += 1

                    text_chunks: list[str] = []
                    tool_calls: list[Any] = []
                    for block in msg.content:
                        if block.type == "text":
                            text_chunks.append(block.text)
                        elif block.type == "tool_use":
                            tool_calls.append(block)

                    if not tool_calls:
                        final = {"text": "".join(text_chunks).strip()}
                        await agent_repo.append_step(
                            pool, run_id=run_id, index=step, kind="FINAL_OUTPUT",
                            payload=final,
                        )
                        step += 1
                        break

                    history.append({"role": "assistant", "content": msg.content})
                    tool_results: list[dict[str, Any]] = []
                    for tc in tool_calls:
                        tool = tools.get(tc.name)
                        await agent_repo.append_step(
                            pool, run_id=run_id, index=step, kind="TOOL_CALL",
                            payload={"tool": tc.name, "input": tc.input, "id": tc.id},
                        )
                        step += 1
                        if tool is None:
                            result_payload: dict[str, Any] = {"ok": False, "error": "unknown tool"}
                        else:
                            try:
                                result_payload = await tool.handler(ctx, dict(tc.input))
                            except Exception as e:  # noqa: BLE001
                                result_payload = {"ok": False, "error": str(e)[:280]}
                        await agent_repo.append_step(
                            pool, run_id=run_id, index=step, kind="TOOL_RESULT",
                            payload={"tool": tc.name, "id": tc.id, "result": result_payload},
                        )
                        step += 1
                        tool_results.append(
                            {
                                "type": "tool_result",
                                "tool_use_id": tc.id,
                                "content": json.dumps(result_payload),
                            }
                        )
                    history.append({"role": "user", "content": tool_results})
                else:
                    # Loop ran to MAX_ITERATIONS without a final answer.
                    final = {"text": "Iteration cap reached", "stopReason": "max_iterations"}

                status = "COMPLETED" if final else "FAILED"
                await agent_repo.finish_run(
                    pool, run_id=run_id, status=status, output=final,
                    tokens_in=tokens_in, tokens_out=tokens_out,
                    cost_micros_usd=cost_micros,
                )
                if tokens_in:
                    await agent_repo.record_usage(
                        pool, tenant_id=tenant_id, project_id=project_id,
                        metric="AI_TOKENS_INPUT", quantity=tokens_in,
                        external_id=f"run-{run_id}-in",
                    )
                if tokens_out:
                    await agent_repo.record_usage(
                        pool, tenant_id=tenant_id, project_id=project_id,
                        metric="AI_TOKENS_OUTPUT", quantity=tokens_out,
                        external_id=f"run-{run_id}-out",
                    )
                await agent_repo.record_usage(
                    pool, tenant_id=tenant_id, project_id=project_id,
                    metric="AI_AGENT_RUN", quantity=1,
                    external_id=f"run-{run_id}",
                )
                log.info(
                    "agent run finished",
                    run_id=run_id, status=status,
                    tokens_in=tokens_in, tokens_out=tokens_out,
                )
        except Exception as e:  # noqa: BLE001
            log.exception("agent run failed", run_id=run_id)
            try:
                await agent_repo.finish_run(
                    pool, run_id=run_id, status="FAILED", output=None,
                    tokens_in=tokens_in, tokens_out=tokens_out,
                    cost_micros_usd=cost_micros,
                    error=str(e)[:500],
                )
            except Exception:
                log.exception("failed marking run FAILED", run_id=run_id)

    # ------------------------------------------------------------------ helpers

    def _pool(self):
        # The asyncpg pool lives on app.state — we use a module-level fallback
        # so unit tests can pass an explicit pool via patch.
        if self._app and hasattr(self._app.state, "pg"):
            return self._app.state.pg
        from fastapi import FastAPI as _FA  # avoid circular at module load
        # During the bg task the app object isn't easily reachable; we read
        # the global pool stashed by lifecycle.py.
        from app import main as _main
        return _main.app.state.pg


# ---------------------------------------------------------------------------


def _split_model(ref: str) -> tuple[str, str]:
    if ":" not in ref:
        return ("anthropic", ref)
    provider, model_id = ref.split(":", 1)
    return provider, model_id


def _format_user_input(payload: dict[str, Any]) -> str:
    """Coerce the trigger JSON into a single user message.

    If the payload has a `text` field we use it directly; otherwise we
    JSON-stringify so the model sees the structured shape verbatim. Either
    way the original payload is in the run's USER_INPUT step for audit."""
    if isinstance(payload.get("text"), str) and payload["text"].strip():
        return payload["text"]
    return json.dumps(payload, ensure_ascii=False)


def _anthropic_tool_specs(tools: dict[str, ToolDefinition]) -> list[dict[str, Any]] | None:
    if not tools:
        return None
    return [
        {
            "name": t.name,
            "description": t.description,
            "input_schema": t.schema,
        }
        for t in tools.values()
    ]


def _anthropic_client() -> AsyncAnthropic:
    api_key = settings.anthropic_api_key or os.environ.get("ANTHROPIC_API_KEY")
    if not api_key:
        raise RuntimeError("ANTHROPIC_API_KEY not configured")
    return AsyncAnthropic(api_key=api_key)
