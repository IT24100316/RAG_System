import logging

from fastapi import APIRouter, Depends, status
from sqlalchemy.orm import Session

from app.agents.main_agent import MainAgent
from app.core.config import Settings, get_settings
from app.database.session import get_db
from app.schemas.agent import AgentQueryRequest, AgentQueryResponse
from app.schemas.chat import CitationResponse
from app.services.llm_service import FALLBACK_ANSWER

logger = logging.getLogger(__name__)

# NOTE: Agent query endpoint is unauthenticated during local Phase 4 development.
# Authentication and authorization MUST be added before any public deployment.
router = APIRouter(prefix="/agent", tags=["Agent"])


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


def get_main_agent() -> MainAgent:
    """Dependency provider for MainAgent (overridable in tests)."""
    return MainAgent()


def execute_agent_query(
    *,
    payload: AgentQueryRequest,
    db: Session,
    main_agent: MainAgent,
) -> AgentQueryResponse:
    """Shared Agentic RAG workflow via MainAgent (Query Understanding, Planner, FullRAGTool, Evaluator)."""
    settings = get_settings()
    try:
        if payload.conversation_context is not None:
            result = main_agent.run(
                db,
                payload.question,
                conversation_context=payload.conversation_context,
            )
        else:
            result = main_agent.run(db, payload.question)
    except Exception as exc:
        safe_msg = _sanitize_error(exc, settings)
        logger.error("Unexpected error during agent query: %s", safe_msg)
        return AgentQueryResponse(
            status="error",
            original_question=payload.question,
            answer=FALLBACK_ANSWER,
            citations=[],
            reason=f"Agent execution failed safely ({safe_msg}).",
            used_fallback=True,
            retrieved_chunks_count=0,
            attempts_used=0,
        )

    return AgentQueryResponse(
        status=result.status,
        original_question=result.original_question,
        final_query=result.final_query,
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
        clarification_question=result.clarification_question,
        reason=result.reason,
        used_fallback=result.used_fallback,
        retrieved_chunks_count=result.retrieved_chunks_count,
        attempts_used=result.attempts_used,
    )


@router.post(
    "/query",
    response_model=AgentQueryResponse,
    status_code=status.HTTP_200_OK,
    summary="Ask a question using the Single Main Agent RAG orchestrator",
)
def query_agent(
    payload: AgentQueryRequest,
    db: Session = Depends(get_db),
    main_agent: MainAgent = Depends(get_main_agent),
) -> AgentQueryResponse:
    """Run Query Understanding, Planner, FullRAGTool, and AnswerEvaluator via MainAgent."""
    return execute_agent_query(payload=payload, db=db, main_agent=main_agent)
