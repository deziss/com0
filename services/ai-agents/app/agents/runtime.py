"""Agent runtime — orchestrates a single AgentRun via a compiled state graph.

Phase 3 swap: the previous version of this module shipped a hand-rolled
linear loop with hard-coded ``while`` semantics. It worked but it didn't
match the architecture promise in plan §6 ("LangGraph + Pydantic AI") and
it left the visual graph editor in the dashboard purely cosmetic.

This refactor compiles the canonical agent graph::

    START → input_guard → model ⇄ model (tool-loop)
                              └──→ output_guard → END

via the in-tree LangGraph-compatible ``StateGraph`` (see
``app/agents/graph/state_graph.py``). The graph wires the existing
primitives without inventing new ones:

  • ``input_guard``  → ``guardrails.check_input`` — block prompt
    injection / oversized inputs before they hit the LLM.
  • ``model``        → one Anthropic turn + tool dispatch — same call
    surface and persistence semantics as before; routed back to itself
    by the conditional edge when the model emitted tool calls.
  • ``output_guard`` → ``guardrails.check_output`` — strip / refuse
    leaked secrets, payment cards, unauthorised tool invocations from
    the final text before the answer is persisted.

Every node persists its work through the same ``agent_repo.append_step``
helper, so existing readers (eval runner, dashboard timeline, Langfuse
exporter) keep working unchanged.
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

from app.agents.graph.state_graph import END, NodeKind, StateGraph
from app.agents.tools.registry import ToolContext, ToolDefinition, load_runtime_tools
from app.core.config import settings
from app.db import agent_repo
from app.gateway import byok
from app.guardrails import guardrails
from app.observability.langfuse import langfuser
from app.rag.retriever import Retriever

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
        resume_history: list[dict] | None = None,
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
        asyncio.create_task(
            self._run_graph(
                run_id=rid,
                agent_id=agent_id,
                tenant_id=tenant_id,
                project_id=project_id,
                conversation_id=conversation_id,
                input_payload=input_payload,
                resume_history=resume_history,
            )
        )
        return rid

    async def _run_graph(
        self,
        *,
        run_id: str,
        agent_id: str,
        tenant_id: str,
        project_id: str,
        conversation_id: str | None,
        input_payload: dict,
        resume_history: list[dict] | None = None,
    ) -> None:
        pool = self._pool()
        try:
            agent = await agent_repo.load_agent(pool, agent_id)
            if agent is None:
                await agent_repo.finish_run(
                    pool, run_id=run_id, status="FAILED", output=None,
                    tokens_in=0, tokens_out=0, cost_micros_usd=0,
                    error="agent not found or disabled",
                )
                return

            provider, model_id = _split_model(agent.model_ref)
            if provider != "anthropic":
                await agent_repo.finish_run(
                    pool, run_id=run_id, status="FAILED", output=None,
                    tokens_in=0, tokens_out=0, cost_micros_usd=0,
                    error=f"provider {provider} not yet wired",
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
                await agent_repo.append_step(
                    pool, run_id=run_id, index=0, kind="USER_INPUT",
                    payload={"input": input_payload, "trigger": "api"},
                )

                history = (
                    list(resume_history)
                    if resume_history
                    else [{"role": "user", "content": _format_user_input(input_payload)}]
                )

                initial_state: dict[str, Any] = {
                    "pool": pool,
                    "ctx": ctx,
                    "agent": agent,
                    "tools": tools,
                    "model_id": model_id,
                    "provider": provider,
                    "run_id": run_id,
                    "tenant_id": tenant_id,
                    "project_id": project_id,
                    "history": history,
                    "step_index": 1,
                    "iteration": 0,
                    "tokens_in": 0,
                    "tokens_out": 0,
                    "final": None,
                    "block_reason": None,
                    "awaiting_human": False,
                    "trace": None,
                }

                graph = _build_persisted_graph(agent.graph) if agent.graph else _build_default_graph()
                compiled = graph.compile()
                with langfuser.trace_agent_run(
                    run_id=run_id,
                    tenant_id=tenant_id,
                    agent_id=agent_id,
                    agent_name=agent.name,
                    input_=input_payload,
                ) as trace:
                    initial_state["trace"] = trace
                    terminal, _steps = await compiled.invoke(initial_state)

                final = terminal.get("final")
                if terminal.get("awaiting_human"):
                    status = "AWAITING_HUMAN"
                    final = {**(final or {}), "conversationHistory": terminal.get("history", [])}
                elif final and not terminal.get("block_reason"):
                    status = "COMPLETED"
                else:
                    status = "FAILED"
                tokens_in = int(terminal.get("tokens_in", 0))
                tokens_out = int(terminal.get("tokens_out", 0))
                error = terminal.get("block_reason")
                await agent_repo.finish_run(
                    pool, run_id=run_id, status=status, output=final,
                    tokens_in=tokens_in, tokens_out=tokens_out,
                    cost_micros_usd=0, error=error,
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
                    tokens_in=0, tokens_out=0, cost_micros_usd=0,
                    error=str(e)[:500],
                )
            except Exception:
                log.exception("failed marking run FAILED", run_id=run_id)

    # ------------------------------------------------------------------ helpers

    def _pool(self):
        if self._app and hasattr(self._app.state, "pg"):
            return self._app.state.pg
        from app import main as _main
        return _main.app.state.pg


# ---------------------------------------------------------------------------
# Graph definition
# ---------------------------------------------------------------------------


def _build_default_graph() -> StateGraph:
    """Canonical input_guard → model loop → output_guard graph.

    Kept as a free function so eval harnesses and unit tests can compile
    a graph with stub node functions and exercise the routing logic
    without hitting Anthropic or Postgres.
    """
    g = StateGraph()
    g.add_node("input_guard", _input_guard_node, kind=NodeKind.GUARDRAIL)
    g.add_node("model", _model_node, kind=NodeKind.LLM)
    g.add_node("output_guard", _output_guard_node, kind=NodeKind.GUARDRAIL)
    g.set_entry_point("input_guard")
    g.add_conditional_edges("input_guard", _after_input_guard)
    g.add_conditional_edges("model", _after_model)
    g.add_edge("output_guard", END)
    return g


_NODE_FN_BY_KIND: dict[str, tuple[Any, NodeKind]] = {}  # populated below


def _build_persisted_graph(spec: dict[str, Any]) -> StateGraph:
    """Compile a StateGraph from the dashboard-saved JSON.

    Honors the persisted entry point, the declared node order, and the
    edges (including ``branches`` maps that route on ``state`` keys).
    Unknown node kinds are rejected at compile time so the graph fails
    loudly instead of silently misbehaving at runtime.
    """
    g = StateGraph()
    nodes_by_id: dict[str, dict[str, Any]] = {}
    for n in spec.get("nodes", []):
        node_id = str(n["id"])
        kind = str(n["kind"])
        if kind not in _NODE_FN_BY_KIND:
            raise ValueError(f"unsupported graph node kind: {kind}")
        fn, ng_kind = _NODE_FN_BY_KIND[kind]
        g.add_node(node_id, fn, kind=ng_kind)
        nodes_by_id[node_id] = n

    entry = str(spec.get("entryPoint") or "")
    if entry not in nodes_by_id:
        raise ValueError(f"entryPoint not in nodes: {entry!r}")
    g.set_entry_point(entry)

    for e in spec.get("edges", []):
        source = str(e["source"])
        branches = e.get("branches")
        if branches:
            # The persisted shape ships a {branch_key: target_id} map. The
            # only branching node we ship today is the LLM/model loop —
            # use the canonical ``_after_model`` router so it returns either
            # the model id itself (loop) or output_guard (final).
            kind = nodes_by_id[source]["kind"]
            if kind == "llm":
                g.add_conditional_edges(source, _after_model)
            else:
                # Generic branching on a state key named after the node id.
                def router(state: dict[str, Any], _src=source, _br=branches) -> str:
                    key = state.get(f"branch:{_src}", "")
                    return _br.get(str(key), END)
                g.add_conditional_edges(source, router)
        else:
            target = str(e.get("target") or END)
            g.add_edge(source, target if target != "__end__" else END)
    return g


def _after_input_guard(state: dict[str, Any]) -> str:
    return END if state.get("block_reason") else "model"


def _after_model(state: dict[str, Any]) -> str:
    if state.get("block_reason"):
        return END
    if state.get("awaiting_human"):
        return "output_guard"
    if state.get("final") is not None:
        return "output_guard"
    if state.get("iteration", 0) >= MAX_ITERATIONS:
        # Loop cap — treat as terminal answer "iteration cap reached" so the
        # output_guard still runs and the response is persisted.
        state["final"] = {"text": "Iteration cap reached", "stopReason": "max_iterations"}
        return "output_guard"
    return "model"


# ---------------------------------------------------------------------------
# Node implementations
# ---------------------------------------------------------------------------


async def _input_guard_node(state: dict[str, Any]) -> dict[str, Any]:
    """Reject prompt-injection / oversized inputs before they reach the LLM."""
    pool = state["pool"]
    run_id = state["run_id"]
    idx = state["step_index"]
    history = state["history"]
    user_text = history[0]["content"] if history else ""

    result = guardrails.check_input(user_text)
    await agent_repo.append_step(
        pool, run_id=run_id, index=idx, kind="GUARDRAIL",
        payload={
            "stage": "input",
            "verdict": result.verdict.value,
            "hits": [_hit_dict(h) for h in result.hits],
        },
    )
    state["step_index"] = idx + 1
    if result.blocked:
        state["block_reason"] = "input blocked by guardrail"
        state["final"] = {
            "text": "I can't process that request.",
            "stopReason": "guardrail_blocked",
        }
        return {}
    if result.redacted_text is not None:
        history[0] = {"role": "user", "content": result.redacted_text}
    return {}


async def _model_node(state: dict[str, Any]) -> dict[str, Any]:
    """One LLM turn; dispatches any returned tool calls inline."""
    pool = state["pool"]
    run_id = state["run_id"]
    agent = state["agent"]
    tools: dict[str, ToolDefinition] = state["tools"]
    ctx = state["ctx"]
    model_id = state["model_id"]
    provider = state["provider"]
    history = state["history"]

    client = await _anthropic_client(state["pool"], state["tenant_id"])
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
            pool, run_id=run_id, index=state["step_index"], kind="MODEL_CALL",
            payload={"error": str(e)[:500]},
        )
        state["step_index"] += 1
        state["block_reason"] = f"model error: {str(e)[:200]}"
        return {}

    elapsed_ms = int((time.monotonic() - started) * 1000)
    in_tok = msg.usage.input_tokens if msg.usage else 0
    out_tok = msg.usage.output_tokens if msg.usage else 0
    state["tokens_in"] += in_tok
    state["tokens_out"] += out_tok

    await agent_repo.append_step(
        pool, run_id=run_id, index=state["step_index"], kind="MODEL_CALL",
        payload={
            "provider": provider,
            "model": model_id,
            "iteration": state["iteration"],
            "elapsedMs": elapsed_ms,
            "stopReason": msg.stop_reason,
        },
        tokens_in=in_tok, tokens_out=out_tok,
    )
    state["step_index"] += 1
    state["iteration"] += 1

    text_chunks: list[str] = []
    tool_calls: list[Any] = []
    for block in msg.content:
        if block.type == "text":
            text_chunks.append(block.text)
        elif block.type == "tool_use":
            tool_calls.append(block)

    trace = state.get("trace")
    langfuser.log_llm_generation(
        trace,
        name=f"llm-turn-{state['iteration'] - 1}",
        model=model_id,
        prompt=history,
        completion="".join(text_chunks) or None,
        prompt_tokens=in_tok,
        completion_tokens=out_tok,
        latency_ms=elapsed_ms,
        metadata={"stop_reason": msg.stop_reason, "tool_calls": len(tool_calls)},
    )

    if not tool_calls:
        state["final"] = {"text": "".join(text_chunks).strip()}
        return {}

    # Serialize content blocks to plain dicts so history is JSON-safe for
    # AWAITING_HUMAN persistence and the Anthropic API re-sends on resume.
    history.append({"role": "assistant", "content": _serialize_content_blocks(msg.content)})
    tool_results: list[dict[str, Any]] = []
    handed_off = False
    for tc in tool_calls:
        tool = tools.get(tc.name)
        await agent_repo.append_step(
            pool, run_id=run_id, index=state["step_index"], kind="TOOL_CALL",
            payload={"tool": tc.name, "input": tc.input, "id": tc.id},
        )
        state["step_index"] += 1
        if tool is None:
            result_payload: dict[str, Any] = {"ok": False, "error": "unknown tool"}
        else:
            try:
                result_payload = await tool.handler(ctx, dict(tc.input))
            except Exception as e:  # noqa: BLE001
                result_payload = {"ok": False, "error": str(e)[:280]}
        if result_payload.get("handedOff"):
            handed_off = True
        await agent_repo.append_step(
            pool, run_id=run_id, index=state["step_index"], kind="TOOL_RESULT",
            payload={"tool": tc.name, "id": tc.id, "result": result_payload},
        )
        state["step_index"] += 1
        tool_results.append(
            {
                "type": "tool_result",
                "tool_use_id": tc.id,
                "content": json.dumps(result_payload),
            }
        )
    history.append({"role": "user", "content": tool_results})
    if handed_off:
        state["awaiting_human"] = True
        state["final"] = state.get("final") or {
            "text": "Transferring you to a human agent.",
            "stopReason": "transfer_to_human",
        }
    return {}


async def _rag_node(state: dict[str, Any]) -> dict[str, Any]:
    """Retrieve KB context for the last user turn and prepend it to history.

    Persisted graphs that include a ``rag`` node opt in to retrieval; the
    default graph skips this entirely. We pick the *last* user message
    rather than the first so the loop variant (model → rag → model) sees
    fresh tool-result context too.
    """
    pool = state["pool"]
    run_id = state["run_id"]
    agent = state["agent"]
    history = state["history"]
    kb_ids = list(agent.knowledge_base_ids or [])
    if not kb_ids:
        await agent_repo.append_step(
            pool, run_id=run_id, index=state["step_index"], kind="RAG_RETRIEVE",
            payload={"skipped": True, "reason": "no knowledge bases bound"},
        )
        state["step_index"] += 1
        return {}
    query = ""
    for msg in reversed(history):
        if msg.get("role") == "user" and isinstance(msg.get("content"), str):
            query = msg["content"]
            break
    retriever = Retriever()
    chunks = await retriever.retrieve(kb_id=kb_ids[0], query=query, top_k=4)
    await agent_repo.append_step(
        pool, run_id=run_id, index=state["step_index"], kind="RAG_RETRIEVE",
        payload={"kb_id": kb_ids[0], "query_preview": query[:120], "hits": len(chunks)},
    )
    state["step_index"] += 1
    if chunks:
        context = "\n\n".join(c.get("text", "") for c in chunks if isinstance(c, dict))
        history.insert(
            0,
            {"role": "user", "content": f"<context>\n{context}\n</context>"},
        )
    return {}


async def _output_guard_node(state: dict[str, Any]) -> dict[str, Any]:
    """Scrub leaked secrets / disallowed tool refs before answer is persisted."""
    pool = state["pool"]
    run_id = state["run_id"]
    final = state.get("final") or {}
    text = final.get("text", "")
    allowed = list((state["tools"] or {}).keys())

    result = guardrails.check_output(text, allowed_tools=allowed)
    await agent_repo.append_step(
        pool, run_id=run_id, index=state["step_index"], kind="GUARDRAIL",
        payload={
            "stage": "output",
            "verdict": result.verdict.value,
            "hits": [_hit_dict(h) for h in result.hits],
        },
    )
    state["step_index"] += 1
    if result.blocked:
        state["final"] = {
            "text": "Response withheld by output guardrails.",
            "stopReason": "guardrail_blocked",
        }
        state["block_reason"] = "output blocked by guardrail"
        return {}

    await agent_repo.append_step(
        pool, run_id=run_id, index=state["step_index"], kind="FINAL_OUTPUT",
        payload=state["final"],
    )
    state["step_index"] += 1
    return {}


# ---------------------------------------------------------------------------


def _hit_dict(h: guardrails.GuardrailHit) -> dict[str, Any]:
    return {
        "rule": h.rule_id,
        "verdict": h.verdict.value,
        "severity": h.severity,
        "detail": h.detail,
        "excerpt": h.excerpt,
    }


def _serialize_content_blocks(content: Any) -> Any:
    """Convert Anthropic SDK content-block objects to plain dicts.

    The Anthropic client returns Pydantic model instances (TextBlock,
    ToolUseBlock, …) in msg.content. We convert them to plain dicts when
    appending to history so that:
      a) JSON serialization succeeds for AWAITING_HUMAN persistence.
      b) The Anthropic API still accepts them on resume (plain dicts and
         model objects are both valid message content).
    """
    if not isinstance(content, list):
        return content
    out: list[Any] = []
    for block in content:
        if isinstance(block, dict):
            out.append(block)
        elif hasattr(block, "model_dump"):
            out.append(block.model_dump())
        elif hasattr(block, "dict"):
            out.append(block.dict())
        else:
            out.append({"type": "text", "text": str(block)})
    return out


def _split_model(ref: str) -> tuple[str, str]:
    if ":" not in ref:
        return ("anthropic", ref)
    provider, model_id = ref.split(":", 1)
    return provider, model_id


def _format_user_input(payload: dict[str, Any]) -> str:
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


_NODE_FN_BY_KIND.update(
    {
        "input_guard": (_input_guard_node, NodeKind.GUARDRAIL),
        "llm": (_model_node, NodeKind.LLM),
        "rag": (_rag_node, NodeKind.TOOL),
        "tool": (_model_node, NodeKind.TOOL),  # tool dispatch is folded into the model node
        "output_guard": (_output_guard_node, NodeKind.GUARDRAIL),
    }
)


async def _anthropic_client(pool: Any, tenant_id: str) -> AsyncAnthropic:
    """Resolve the tenant's Anthropic credential via BYOK; fall back to platform."""
    try:
        cred = await byok.resolve(pool, tenant_id=tenant_id, provider="anthropic")
        return AsyncAnthropic(api_key=cred.api_key, base_url=cred.endpoint or None)
    except byok.ByokError:
        api_key = settings.anthropic_api_key or os.environ.get("ANTHROPIC_API_KEY")
        if not api_key:
            raise RuntimeError("ANTHROPIC_API_KEY not configured")
        return AsyncAnthropic(api_key=api_key)
