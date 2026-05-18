"""HTTP surface for the NL→DSL translator.

The control plane's ``SegmentsService.fromNaturalLanguage`` POSTs here
when an operator types a phrase like "users who churned in the last 30
days and prefer SMS". We return a validated DSL clause; the control
plane then compiles it to safe parameterised SQL and runs the count.

Endpoint contract is intentionally narrow: phrase in, dsl out, no
tenant/project context — the AI plane only sees the phrase, never the
target tenant's data. The dsl is a strict allow-listed JSON shape
(see ``app.segments.nl_to_dsl.validate``).
"""
from __future__ import annotations

from fastapi import APIRouter, HTTPException, status
from pydantic import BaseModel, Field

from app.segments.nl_to_dsl import InvalidClause, translate

router = APIRouter()


class TranslateRequest(BaseModel):
    phrase: str = Field(..., min_length=1, max_length=500)
    dslVersion: int = 1


class TranslateResponse(BaseModel):
    dsl: dict
    source: str  # "heuristic" | "llm"


@router.post("/translate", response_model=TranslateResponse)
async def translate_endpoint(req: TranslateRequest) -> TranslateResponse:
    if req.dslVersion != 1:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"unsupported dslVersion={req.dslVersion}; this build emits v1",
        )
    try:
        # Heuristic-only for now; the LLM path is wired through
        # ``llm_complete`` once the gateway is reachable from this route
        # (Phase 3 auth wiring).
        dsl = await translate(req.phrase, llm_complete=None)
    except InvalidClause as e:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"could not translate: {e}",
        ) from e
    return TranslateResponse(dsl=dsl, source="heuristic")
