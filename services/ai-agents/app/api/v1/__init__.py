from fastapi import APIRouter

from app.api.v1 import agents, evals, llm, rag, segments, voice

router = APIRouter()
router.include_router(llm.router, prefix="/llm", tags=["llm"])
router.include_router(agents.router, prefix="/agents", tags=["agents"])
router.include_router(rag.router, prefix="/rag", tags=["rag"])
router.include_router(evals.router, prefix="/evals", tags=["evals"])
router.include_router(segments.router, prefix="/segments", tags=["segments"])
router.include_router(voice.router, prefix="/voice", tags=["voice"])
