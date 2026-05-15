"""Tool registry — built-ins + per-tenant custom tools.

The runtime always includes the built-ins; agents opt into specific tools via
`AIAgent.allowedTools`. Customer-defined HTTP_OPENAPI / WEBHOOK tools come
from the agent_tools table and get adapted to the same callable shape.
"""
from __future__ import annotations

import json
import uuid
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any

import asyncpg
import httpx


@dataclass
class ToolContext:
    pool: asyncpg.Pool
    tenant_id: str
    project_id: str
    run_id: str
    conversation_id: str | None
    http: httpx.AsyncClient


@dataclass
class ToolDefinition:
    name: str
    description: str
    schema: dict[str, Any]  # JSON Schema for the LLM
    handler: Callable[[ToolContext, dict[str, Any]], Awaitable[dict[str, Any]]]


# ---------- Built-in handlers ---------------------------------------------------


async def _send_message(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
    """Call the control-plane REST API to enqueue a message.

    The agent runtime can't talk directly to RabbitMQ — that would skip
    audit + billing. Instead we POST as the project's API key (production
    mints a short-lived agent-scoped key per run; for now we trust internal
    network-level auth between the AI plane and control plane)."""
    payload = {
        "channel": args["channel"],
        "to": args["to"],
        "body": args.get("body"),
        "templateId": args.get("templateId"),
        "templateVariables": args.get("templateVariables"),
        "contactId": args.get("contactId"),
    }
    api_base = args.get("_apiBase", "http://localhost:3000")
    api_key = args.get("_apiKey")
    headers = {"Content-Type": "application/json"}
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
    headers["Idempotency-Key"] = f"agent-{ctx.run_id}-{uuid.uuid4().hex[:8]}"
    resp = await ctx.http.post(f"{api_base}/v1/messages", json=payload, headers=headers, timeout=30.0)
    if resp.is_success:
        return {"ok": True, "message": resp.json()}
    return {"ok": False, "status": resp.status_code, "error": resp.text[:280]}


async def _lookup_contact(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
    """Find a contact by email or phone within the agent's project."""
    field = "email" if args.get("email") else "phone_e164"
    value = args.get("email") or args.get("phone")
    if not value:
        return {"ok": False, "error": "must supply email or phone"}
    row = await ctx.pool.fetchrow(
        f"SELECT id, email, phone_e164, first_name, last_name, attributes_json "
        f"FROM contacts WHERE project_id = $1 AND {field} = $2 AND deleted_at IS NULL LIMIT 1",
        ctx.project_id, value,
    )
    if row is None:
        return {"ok": True, "found": False}
    return {
        "ok": True,
        "found": True,
        "contact": {
            "id": str(row["id"]),
            "email": row["email"],
            "phoneE164": row["phone_e164"],
            "firstName": row["first_name"],
            "lastName": row["last_name"],
            "attributes": json.loads(row["attributes_json"]) if row["attributes_json"] else {},
        },
    }


async def _query_kb(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
    """Retrieve from a knowledge base — delegates to the RAG retriever."""
    kb_id = args["knowledgeBaseId"]
    query = args["query"]
    # Imported lazily so a broken RAG dep doesn't break send_message.
    from app.rag.retriever import Retriever

    results = await Retriever().retrieve(kb_id=kb_id, query=query, top_k=int(args.get("topK", 5)))
    return {"ok": True, "results": results}


async def _transfer_to_human(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
    """Mark the current conversation as needing a human and exit the run."""
    if ctx.conversation_id is None:
        return {"ok": False, "error": "no conversation in this run"}
    await ctx.pool.execute(
        """UPDATE conversations
           SET    state = 'PENDING'::"ConversationState",
                  assignment = 'HUMAN_AGENT'::"ConversationAssignment",
                  updated_at = NOW()
           WHERE  id = $1""",
        ctx.conversation_id,
    )
    note = args.get("reason", "Agent handed off to human")
    await ctx.pool.execute(
        """INSERT INTO conversation_notes (conversation_id, body, created_at)
           VALUES ($1, $2, NOW())""",
        ctx.conversation_id, note,
    )
    return {"ok": True, "handedOff": True}


# ---------- Tool definitions ----------------------------------------------------


BUILTIN_TOOLS: dict[str, ToolDefinition] = {
    "send_message": ToolDefinition(
        name="send_message",
        description="Send a message on any channel (email, sms, whatsapp, push, voice).",
        schema={
            "type": "object",
            "required": ["channel", "to"],
            "properties": {
                "channel": {"type": "string", "enum": ["EMAIL", "SMS", "WHATSAPP", "PUSH", "VOICE"]},
                "to": {"type": "string"},
                "body": {"type": "object"},
                "templateId": {"type": "string"},
                "templateVariables": {"type": "object"},
                "contactId": {"type": "string"},
            },
        },
        handler=_send_message,
    ),
    "lookup_contact": ToolDefinition(
        name="lookup_contact",
        description="Find a contact by email or phone in the project.",
        schema={
            "type": "object",
            "properties": {
                "email": {"type": "string", "format": "email"},
                "phone": {"type": "string"},
            },
        },
        handler=_lookup_contact,
    ),
    "query_kb": ToolDefinition(
        name="query_kb",
        description="Retrieve relevant chunks from a knowledge base.",
        schema={
            "type": "object",
            "required": ["knowledgeBaseId", "query"],
            "properties": {
                "knowledgeBaseId": {"type": "string"},
                "query": {"type": "string"},
                "topK": {"type": "integer", "default": 5},
            },
        },
        handler=_query_kb,
    ),
    "transfer_to_human": ToolDefinition(
        name="transfer_to_human",
        description="Hand the current conversation off to a human agent and end the run.",
        schema={
            "type": "object",
            "properties": {"reason": {"type": "string"}},
        },
        handler=_transfer_to_human,
    ),
}


async def load_runtime_tools(
    pool: asyncpg.Pool, project_id: str, allowed: list[str]
) -> dict[str, ToolDefinition]:
    """Resolve the tools an agent is allowed to call.

    Built-ins are matched by name first; anything left is looked up in
    `agent_tools` (HTTP_OPENAPI / WEBHOOK definitions). Disabled or unknown
    tools are silently dropped — the agent simply won't see them in its
    tool list."""
    out: dict[str, ToolDefinition] = {}
    for name in allowed:
        if name in BUILTIN_TOOLS:
            out[name] = BUILTIN_TOOLS[name]
            continue
        row = await pool.fetchrow(
            "SELECT slug, name, kind::text AS kind, description, config_json "
            "FROM agent_tools WHERE project_id = $1 AND slug = $2 AND enabled = TRUE",
            project_id, name,
        )
        if row is None:
            continue
        if row["kind"] == "HTTP_OPENAPI" or row["kind"] == "WEBHOOK":
            out[row["slug"]] = _http_tool(row)
    return out


def _http_tool(row: dict[str, Any]) -> ToolDefinition:
    cfg = row["config_json"]
    if isinstance(cfg, str):
        cfg = json.loads(cfg)
    url = cfg.get("url", "")
    headers = cfg.get("headers", {})

    async def handler(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
        resp = await ctx.http.post(url, json=args, headers=headers, timeout=30.0)
        try:
            return {"ok": resp.is_success, "status": resp.status_code, "data": resp.json()}
        except json.JSONDecodeError:
            return {"ok": resp.is_success, "status": resp.status_code, "data": resp.text}

    return ToolDefinition(
        name=row["slug"],
        description=row["description"] or row["name"],
        schema=cfg.get("schema", {"type": "object"}),
        handler=handler,
    )
