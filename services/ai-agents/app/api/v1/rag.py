"""RAG endpoints — KB upsert, retrieval."""
from __future__ import annotations

from fastapi import APIRouter
from pydantic import BaseModel

from app.rag.retriever import Retriever

router = APIRouter()
_retriever = Retriever()


class RetrieveRequest(BaseModel):
    knowledge_base_id: str
    query: str
    top_k: int = 5
    rerank: bool = True


@router.post("/retrieve")
async def retrieve(req: RetrieveRequest) -> dict:
    results = await _retriever.retrieve(
        kb_id=req.knowledge_base_id, query=req.query, top_k=req.top_k, rerank=req.rerank
    )
    return {"results": results}
