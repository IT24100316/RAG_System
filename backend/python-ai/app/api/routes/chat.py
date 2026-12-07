import logging

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy.orm import Session

from app.core.config import Settings, get_settings
from app.database.session import get_db
from app.schemas.chat import ChatQueryRequest, ChatQueryResponse, CitationResponse
from app.services.embedding_service import EmbeddingServiceError
from app.services.llm_service import LLMServiceError
from app.services.qdrant_service import QdrantServiceError
from app.services.rag_query_service import RAGQueryError, RAGQueryService

logger = logging.getLogger(__name__)

# NOTE: Chat query endpoint is unauthenticated during local Phase 2 development.
# Authentication and authorization MUST be added before any public deployment.
router = APIRouter(prefix="/chat", tags=["Chat"])


def _sanitize_error(exc: Exception, settings: Settings) -> str:
    msg = str(exc) or exc.__class__.__name__
    for secret in (
        settings.GEMINI_API_KEY,
        settings.SUPABASE_SERVICE_ROLE_KEY,
        settings.QDRANT_API_KEY,
        settings.INTERNAL_API_KEY,
    ):
        if secret:
            msg = msg.replace(secret, "[REDACTED]")
    return msg


def get_rag_query_service() -> RAGQueryService:
    """Dependency provider for RAGQueryService (overridable in tests)."""
    return RAGQueryService()


def execute_chat_query(
    *,
    payload: ChatQueryRequest,
    db: Session,
    rag_service: RAGQueryService,
) -> ChatQueryResponse:
    """Shared basic RAG workflow: embed question, retrieve active-run chunks, and generate cited answer."""
    settings = get_settings()
    try:
        result = rag_service.answer_question(db, payload.question)
    except RAGQueryError as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=str(exc),
        ) from exc
    except QdrantServiceError as exc:
        safe_msg = _sanitize_error(exc, settings)
        logger.warning("Qdrant failure during chat query: %s", safe_msg)
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=f"Vector retrieval service is unavailable: {safe_msg}",
        ) from exc
    except (EmbeddingServiceError, LLMServiceError) as exc:
        safe_msg = _sanitize_error(exc, settings)
        if "is not configured" in safe_msg.lower() or "must be configured" in safe_msg.lower():
            logger.error("Chat service misconfigured: %s", safe_msg)
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail=f"AI service is not configured: {safe_msg}",
            ) from exc
        logger.warning("Upstream Gemini error during chat query: %s", safe_msg)
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=f"Upstream AI generation service failed: {safe_msg}",
        ) from exc
    except Exception as exc:
        logger.error("Unexpected error during chat query: %s", _sanitize_error(exc, settings))
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="An internal server error occurred while processing the query.",
        ) from exc

    return ChatQueryResponse(
        question=result.question,
        answer=result.answer,
        citations=[
            CitationResponse(
                document_id=c.document_id,
                filename=c.filename,
                page_number=c.page_number,
                chunk_index=c.chunk_index,
                score=c.score,
                snippet=c.snippet,
            )
            for c in result.citations
        ],
        used_fallback=result.used_fallback,
        retrieved_chunks_count=result.retrieved_chunks_count,
    )


@router.post(
    "/query",
    response_model=ChatQueryResponse,
    status_code=status.HTTP_200_OK,
    summary="Ask a question against indexed PDF documents",
)
def query_documents(
    payload: ChatQueryRequest,
    db: Session = Depends(get_db),
    rag_service: RAGQueryService = Depends(get_rag_query_service),
) -> ChatQueryResponse:
    """Embed question, retrieve active-run Qdrant chunks, and generate a cited answer."""
    return execute_chat_query(payload=payload, db=db, rag_service=rag_service)
