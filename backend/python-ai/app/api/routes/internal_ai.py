from fastapi import APIRouter, Depends, status
from sqlalchemy.orm import Session

from app.agents.main_agent import MainAgent
from app.api.routes.agent import execute_agent_query, get_main_agent
from app.api.routes.chat import execute_chat_query, get_rag_query_service
from app.core.internal_auth import require_internal_api_key
from app.database.session import get_db
from app.schemas.agent import AgentQueryRequest, AgentQueryResponse
from app.schemas.chat import ChatQueryRequest, ChatQueryResponse
from app.schemas.health import HealthResponse
from app.services.health_service import get_health_status
from app.services.rag_query_service import RAGQueryService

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


@router.get(
    "/health",
    response_model=HealthResponse,
    status_code=status.HTTP_200_OK,
    summary="System health check (Internal service-to-service)",
)
def internal_health_check() -> HealthResponse:
    """Return Python backend, PostgreSQL, and Qdrant health independently."""
    return get_health_status()
