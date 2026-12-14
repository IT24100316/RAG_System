import logging

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy.orm import Session

from app.agents.main_agent import MainAgent
from app.api.routes.agent import execute_agent_query, get_main_agent
from app.api.routes.chat import execute_chat_query, get_rag_query_service
from app.core.config import Settings, get_settings
from app.core.internal_auth import get_internal_auth_settings, require_internal_api_key
from app.database.session import get_db
from app.schemas.agent import AgentQueryRequest, AgentQueryResponse
from app.schemas.chat import ChatQueryRequest, ChatQueryResponse
from app.schemas.health import HealthResponse
from app.schemas.memory import SummarizeMemoryRequest, SummarizeMemoryResponse
from app.services.health_service import get_health_status
from app.services.llm_service import LLMService, LLMServiceError
from app.services.rag_query_service import RAGQueryService

logger = logging.getLogger(__name__)

def get_llm_service() -> LLMService:
    """Dependency provider for LLMService (overridable in tests)."""
    return LLMService()


def _sanitize_internal_error(exc: Exception, settings: Settings) -> str:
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

router = APIRouter(
    prefix="/internal",
    tags=["Internal AI"],
    dependencies=[Depends(require_internal_api_key)],
)


@router.post(
    "/chat/query",
    response_model=ChatQueryResponse,
    status_code=status.HTTP_200_OK,
    summary="Ask a question against indexed PDF documents (Internal service-to-service)",
)
def internal_chat_query(
    payload: ChatQueryRequest,
    db: Session = Depends(get_db),
    rag_service: RAGQueryService = Depends(get_rag_query_service),
) -> ChatQueryResponse:
    """Delegate internal basic RAG query to the shared chat query workflow."""
    return execute_chat_query(payload=payload, db=db, rag_service=rag_service)


@router.post(
    "/agent/query",
    response_model=AgentQueryResponse,
    status_code=status.HTTP_200_OK,
    summary="Ask a question using MainAgent RAG orchestrator (Internal service-to-service)",
)
def internal_agent_query(
    payload: AgentQueryRequest,
    db: Session = Depends(get_db),
    main_agent: MainAgent = Depends(get_main_agent),
) -> AgentQueryResponse:
    """Delegate internal Agentic RAG query to the shared MainAgent workflow."""
    return execute_agent_query(payload=payload, db=db, main_agent=main_agent)


@router.post(
    "/memory/summarize",
    response_model=SummarizeMemoryResponse,
    status_code=status.HTTP_200_OK,
    summary="Generate stateless rolling conversation summary (Internal service-to-service)",
)
async def internal_memory_summarize(
    payload: SummarizeMemoryRequest,
    llm_service: LLMService = Depends(get_llm_service),
    settings: Settings = Depends(get_internal_auth_settings),
) -> SummarizeMemoryResponse:
    """Statelessly summarize completed conversation turns without touching PostgreSQL."""
    try:
        summary_text = await llm_service.summarize_conversation(
            previous_summary=payload.previous_summary,
            turns=payload.turns,
        )
        return SummarizeMemoryResponse(summary_text=summary_text)
    except LLMServiceError as exc:
        safe_msg = _sanitize_internal_error(exc, settings)
        if "is not configured" in safe_msg.lower() or "must be configured" in safe_msg.lower():
            logger.error("Memory summarization misconfigured: %s", safe_msg)
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail=f"Memory summarization service is misconfigured: {safe_msg}",
            ) from exc
        logger.warning("LLM failure during memory summarization: %s", safe_msg)
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=f"Memory summarization service is unavailable: {safe_msg}",
        ) from exc


@router.get(
    "/health",
    response_model=HealthResponse,
    status_code=status.HTTP_200_OK,
    summary="System health check (Internal service-to-service)",
)
def internal_health_check() -> HealthResponse:
    """Return Python backend, PostgreSQL, and Qdrant health independently."""
    return get_health_status()
