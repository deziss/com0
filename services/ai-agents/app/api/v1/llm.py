"""LLM gateway endpoint — provider-routed chat completions with streaming."""
from __future__ import annotations

from typing import Literal

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field
from sse_starlette.sse import EventSourceResponse

from app.gateway.router import LLMRouter

router = APIRouter()
_llm = LLMRouter()


class ChatMessage(BaseModel):
    role: Literal["system", "user", "assistant", "tool"]
    content: str


class ChatRequest(BaseModel):
    model: str = Field(..., description="provider:model_id, e.g. 'anthropic:claude-opus-4-7'")
    messages: list[ChatMessage]
    temperature: float = 0.7
    max_tokens: int | None = None
    stream: bool = False
    tenant_id: str | None = None  # for cost attribution + Langfuse tagging


@router.post("/chat")
async def chat(req: ChatRequest):
    try:
        if req.stream:
            return EventSourceResponse(_llm.stream(req))
        return await _llm.complete(req)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
