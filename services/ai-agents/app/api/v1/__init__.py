from fastapi import APIRouter

from app.api.v1 import agents, llm, rag

router = APIRouter()
router.include_router(llm.router, prefix="/llm", tags=["llm"])
router.include_router(agents.router, prefix="/agents", tags=["agents"])
router.include_router(rag.router, prefix="/rag", tags=["rag"])
