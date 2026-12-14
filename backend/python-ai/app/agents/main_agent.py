import logging
import time
from typing import Any, Literal, Optional

from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app.agents.evaluator import AnswerEvaluator, AnswerEvaluatorResult
from app.agents.planner import PlannerComponent
from app.agents.query_understanding import QueryUnderstandingComponent
from app.core.config import Settings, get_settings
from app.schemas.memory import ConversationContext
from app.services.llm_service import FALLBACK_ANSWER
from app.tools.full_rag_tool import FullRAGTool, FullRAGToolResult, ToolCitation

logger = logging.getLogger(__name__)

MainAgentStatus = Literal[
    "answered",
    "clarification_needed",
    "invalid_query",
    "abstained",
    "error",
]


class MainAgentResult(BaseModel):
    """Structured final result returned by MainAgent."""

    status: MainAgentStatus
    original_question: str
    final_query: Optional[str] = None
    answer: str = ""
    citations: list[ToolCitation] = Field(default_factory=list)
    clarification_question: Optional[str] = None
    reason: Optional[str] = None
    used_fallback: bool = False
    retrieved_chunks_count: int = 0
    attempts_used: int = 0
    tried_queries: list[str] = Field(default_factory=list)
    latency_ms: float = 0.0


class MainAgent:
    """Single deterministic orchestrator coordinating Phase 4 components."""

    def __init__(
        self,
        *,
        query_understanding: Optional[QueryUnderstandingComponent] = None,
        planner: Optional[PlannerComponent] = None,
        rag_tool: Optional[FullRAGTool] = None,
        evaluator: Optional[AnswerEvaluator] = None,
        settings: Optional[Settings] = None,
    ):
        self._settings = settings or get_settings()
        self._query_understanding = query_understanding or QueryUnderstandingComponent(
            settings=self._settings
        )
        self._planner = planner or PlannerComponent()
        self._rag_tool = rag_tool or FullRAGTool(settings=self._settings)
        self._evaluator = evaluator or AnswerEvaluator(settings=self._settings)

    def _sanitize_error(self, exc: Exception) -> str:
        msg = str(exc) or exc.__class__.__name__
        for secret in (
            self._settings.GEMINI_API_KEY,
            self._settings.SUPABASE_SERVICE_ROLE_KEY,
            self._settings.QDRANT_API_KEY,
        ):
            if secret:
                msg = msg.replace(secret, "[REDACTED]")
        return msg

    def _elapsed_ms(self, start_time: float) -> float:
        return round((time.perf_counter() - start_time) * 1000.0, 2)

    def _error_result(
        self,
        *,
        start_time: float,
        original_question: str,
        reason: str,
        final_query: Optional[str] = None,
        attempts_used: int = 0,
        tried_queries: Optional[list[str]] = None,
    ) -> MainAgentResult:
        return MainAgentResult(
            status="error",
            original_question=original_question,
            final_query=final_query,
            answer=FALLBACK_ANSWER,
            citations=[],
            reason=reason,
            used_fallback=True,
            retrieved_chunks_count=0,
            attempts_used=attempts_used,
            tried_queries=tried_queries or [],
            latency_ms=self._elapsed_ms(start_time),
        )

    def run(
        self,
        db: Session,
        question: str,
        *,
        conversation_context: Optional[ConversationContext | dict[str, Any]] = None,
    ) -> MainAgentResult:
        """Orchestrate Query Understanding, Planner, FullRAGTool, and AnswerEvaluator."""
        t0 = time.perf_counter()
        raw_question = question.strip() if isinstance(question, str) else ""

        try:
            if conversation_context is not None:
                qu_res = self._query_understanding.analyze(
                    question,
                    conversation_context=conversation_context,
                )
            else:
                qu_res = self._query_understanding.analyze(question)
        except Exception as exc:
            safe_msg = self._sanitize_error(exc)
            logger.error("MainAgent QueryUnderstanding unexpected failure: %s", safe_msg)
            return self._error_result(
                start_time=t0,
                original_question=raw_question,
                reason=f"Query understanding failed safely ({safe_msg}).",
            )

        original_question = qu_res.original_query or raw_question

        try:
            decision = self._planner.plan(
                qu_res,
                evaluation=None,
                attempt_count=0,
                tried_queries=(),
            )
        except Exception as exc:
            safe_msg = self._sanitize_error(exc)
            logger.error("MainAgent initial Planner unexpected failure: %s", safe_msg)
            return self._error_result(
                start_time=t0,
                original_question=original_question,
                reason=f"Planner failed safely ({safe_msg}).",
            )

        if decision.action == "RETURN_INVALID":
            return MainAgentResult(
                status="invalid_query",
                original_question=original_question,
                reason=decision.reason,
                latency_ms=self._elapsed_ms(t0),
            )

        if decision.action == "ASK_CLARIFICATION":
            return MainAgentResult(
                status="clarification_needed",
                original_question=original_question,
                clarification_question=decision.clarification_question,
                reason=decision.reason,
                latency_ms=self._elapsed_ms(t0),
            )

        if decision.action == "ABSTAIN":
            return MainAgentResult(
                status="abstained",
                original_question=original_question,
                answer=FALLBACK_ANSWER,
                reason=decision.reason,
                used_fallback=True,
                latency_ms=self._elapsed_ms(t0),
            )

        attempt_count = 0
        tried_queries: list[str] = []
        last_rag_res: Optional[FullRAGToolResult] = None
        last_eval_res: Optional[AnswerEvaluatorResult] = None
        max_iterations = max(1, self._planner.max_attempts)
        iterations = 0
        loop_guard_reason: Optional[str] = None

        while decision.action in {"CALL_RAG", "REWRITE_AND_RETRY"}:
            query_candidate = (
                decision.query_to_use.strip()
                if isinstance(decision.query_to_use, str)
                else ""
            )
            if (
                iterations >= max_iterations
                or attempt_count >= self._planner.max_attempts
                or not query_candidate
            ):
                loop_guard_reason = "Defensive orchestration loop limit reached; abstaining."
                logger.warning("MainAgent triggered defensive loop guard after %d attempt(s).", attempt_count)
                break

            iterations += 1
            attempt_count = decision.attempt_number
            tried_queries.append(query_candidate)

            try:
                if conversation_context is not None:
                    last_rag_res = self._rag_tool.run(
                        db,
                        query_candidate,
                        original_question=original_question,
                        conversation_context=conversation_context,
                    )
                else:
                    last_rag_res = self._rag_tool.run(
                        db,
                        query_candidate,
                        original_question=original_question,
                    )
            except Exception as exc:
                safe_msg = self._sanitize_error(exc)
                logger.error("MainAgent FullRAGTool unexpected failure: %s", safe_msg)
                return self._error_result(
                    start_time=t0,
                    original_question=original_question,
                    final_query=query_candidate,
                    reason=f"RAG tool execution failed safely ({safe_msg}).",
                    attempts_used=attempt_count,
                    tried_queries=tried_queries,
                )

            try:
                last_eval_res = self._evaluator.evaluate(last_rag_res)
            except Exception as exc:
                safe_msg = self._sanitize_error(exc)
                logger.error("MainAgent AnswerEvaluator unexpected failure: %s", safe_msg)
                return self._error_result(
                    start_time=t0,
                    original_question=original_question,
                    final_query=last_rag_res.executed_query,
                    reason=f"Answer evaluation failed safely ({safe_msg}).",
                    attempts_used=attempt_count,
                    tried_queries=tried_queries,
                )

            try:
                decision = self._planner.plan(
                    qu_res,
                    evaluation=last_eval_res.to_evaluation_summary(),
                    attempt_count=attempt_count,
                    tried_queries=tried_queries,
                )
            except Exception as exc:
                safe_msg = self._sanitize_error(exc)
                logger.error("MainAgent post-evaluation Planner unexpected failure: %s", safe_msg)
                return self._error_result(
                    start_time=t0,
                    original_question=original_question,
                    final_query=last_rag_res.executed_query,
                    reason=f"Planner failed safely ({safe_msg}).",
                    attempts_used=attempt_count,
                    tried_queries=tried_queries,
                )

        if decision.action == "ACCEPT_RESULT" and last_rag_res is not None:
            return MainAgentResult(
                status="answered",
                original_question=original_question,
                final_query=last_rag_res.executed_query,
                answer=last_rag_res.answer,
                citations=last_rag_res.citations,
                reason=decision.reason,
                used_fallback=last_rag_res.used_fallback,
                retrieved_chunks_count=last_rag_res.retrieved_chunks_count,
                attempts_used=attempt_count,
                tried_queries=tried_queries,
                latency_ms=self._elapsed_ms(t0),
            )

        safe_answer = (
            last_rag_res.answer
            if (
                last_rag_res is not None
                and last_rag_res.success
                and last_rag_res.used_fallback
                and last_rag_res.answer
            )
            else FALLBACK_ANSWER
        )
        return MainAgentResult(
            status="abstained",
            original_question=original_question,
            final_query=last_rag_res.executed_query if last_rag_res is not None else None,
            answer=safe_answer,
            citations=[],
            reason=loop_guard_reason or decision.reason,
            used_fallback=True,
            retrieved_chunks_count=last_rag_res.retrieved_chunks_count if last_rag_res is not None else 0,
            attempts_used=attempt_count,
            tried_queries=tried_queries,
            latency_ms=self._elapsed_ms(t0),
        )
