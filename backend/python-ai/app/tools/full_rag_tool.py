import logging
import time
from typing import Any, Optional

from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app.core.config import Settings, get_settings
from app.services.embedding_service import EmbeddingServiceError
from app.services.llm_service import LLMServiceError, resolve_conversation_context
from app.services.qdrant_service import QdrantServiceError
from app.services.rag_query_service import RAGQueryError, RAGQueryService

logger = logging.getLogger(__name__)


class ToolCitation(BaseModel):
    """Structured citation mapped from RAGQueryResult.citations."""

    document_id: str
    filename: str
    page_number: int
    chunk_index: int
    score: float
    snippet: str


class ToolEvidenceChunk(BaseModel):
    """Exact retrieved chunk evidence preserved from RAGQueryResult.retrieved_chunks."""

    document_id: str
    ingestion_run_id: str
    filename: str
    page_number: int
    chunk_index: int
    total_pages: Optional[int] = None
    text: str
    score: float


class FullRAGToolResult(BaseModel):
    """Structured Full RAG Tool output returned to the Main Agent and Evaluator."""

    original_question: str
    executed_query: str
    answer: str = ""
    citations: list[ToolCitation] = Field(default_factory=list)
    retrieved_chunks: list[ToolEvidenceChunk] = Field(default_factory=list)
    citation_count: int = 0
    similarity_scores: list[float] = Field(default_factory=list)
    top_score: Optional[float] = None
    used_fallback: bool = False
    retrieved_chunks_count: int = 0
    model: Optional[str] = None
    temperature: Optional[float] = None
    success: bool = True
    error_type: Optional[str] = None
    error_message: Optional[str] = None
    latency_ms: float = 0.0


def _sanitize_error(exc: Exception, settings: Settings) -> str:
    msg = str(exc) or exc.__class__.__name__
    for secret in (
        settings.GEMINI_API_KEY,
        settings.SUPABASE_SERVICE_ROLE_KEY,
        settings.QDRANT_API_KEY,
    ):
        if secret:
            msg = msg.replace(secret, "[REDACTED]")
    return msg


class FullRAGTool:
    """Agent-callable tool wrapping the locked Phase 2 + Phase 3 RAGQueryService."""

    name: str = "full_rag_tool"
    description: str = (
        "Answers questions strictly from indexed PDF documents using the existing "
        "RAGQueryService pipeline."
    )

    def __init__(
        self,
        *,
        rag_service: Optional[RAGQueryService] = None,
        settings: Optional[Settings] = None,
    ):
        self._settings = settings or get_settings()
        self._rag_service = rag_service or RAGQueryService(settings=self._settings)

    def run(
        self,
        db: Session,
        query: str,
        *,
        original_question: Optional[str] = None,
        conversation_context: Optional[Any] = None,
    ) -> FullRAGToolResult:
        """Invoke RAGQueryService.answer_question without modifying caller session."""
        t0 = time.perf_counter()
        orig = original_question if isinstance(original_question, str) else (query if isinstance(query, str) else "")
        usable_context = resolve_conversation_context(conversation_context)

        if not isinstance(query, str) or not query.strip():
            return FullRAGToolResult(
                original_question=orig,
                executed_query=query if isinstance(query, str) else "",
                success=False,
                used_fallback=False,
                error_type="RAGQueryError",
                error_message="Query must be a non-empty string.",
                latency_ms=round((time.perf_counter() - t0) * 1000.0, 2),
            )

        try:
            if usable_context is not None:
                rag_res = self._rag_service.answer_question(
                    db,
                    query,
                    conversation_context=usable_context,
                )
            else:
                rag_res = self._rag_service.answer_question(db, query)
        except (RAGQueryError, QdrantServiceError, EmbeddingServiceError, LLMServiceError) as exc:
            safe_msg = _sanitize_error(exc, self._settings)
            logger.warning("FullRAGTool service error (%s): %s", exc.__class__.__name__, safe_msg)
            return FullRAGToolResult(
                original_question=orig,
                executed_query=query,
                success=False,
                used_fallback=False,
                error_type=exc.__class__.__name__,
                error_message=safe_msg,
                latency_ms=round((time.perf_counter() - t0) * 1000.0, 2),
            )
        except Exception as exc:
            safe_msg = _sanitize_error(exc, self._settings)
            logger.error("FullRAGTool unexpected error (%s): %s", exc.__class__.__name__, safe_msg)
            return FullRAGToolResult(
                original_question=orig,
                executed_query=query,
                success=False,
                used_fallback=False,
                error_type=exc.__class__.__name__,
                error_message=safe_msg,
                latency_ms=round((time.perf_counter() - t0) * 1000.0, 2),
            )

        tool_citations = [
            ToolCitation(
                document_id=c.document_id,
                filename=c.filename,
                page_number=c.page_number,
                chunk_index=c.chunk_index,
                score=c.score,
                snippet=c.snippet,
            )
            for c in rag_res.citations
        ]
        scores = [c.score for c in tool_citations]
        evidence_chunks = [
            ToolEvidenceChunk(
                document_id=ch.document_id,
                ingestion_run_id=ch.ingestion_run_id,
                filename=ch.filename,
                page_number=ch.page_number,
                chunk_index=ch.chunk_index,
                total_pages=ch.total_pages,
                text=ch.text,
                score=ch.score,
            )
            for ch in (getattr(rag_res, "retrieved_chunks", None) or ())
        ]

        return FullRAGToolResult(
            original_question=orig,
            executed_query=query,
            answer=rag_res.answer,
            citations=tool_citations,
            retrieved_chunks=evidence_chunks,
            citation_count=len(tool_citations),
            similarity_scores=scores,
            top_score=max(scores) if scores else None,
            used_fallback=rag_res.used_fallback,
            retrieved_chunks_count=rag_res.retrieved_chunks_count,
            model=rag_res.model,
            temperature=rag_res.temperature,
            success=True,
            latency_ms=round((time.perf_counter() - t0) * 1000.0, 2),
        )
