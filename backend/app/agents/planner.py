from typing import Literal, Optional, Sequence

from pydantic import BaseModel

from app.agents.query_understanding import QueryUnderstandingResult

PlannerAction = Literal[
    "CALL_RAG",
    "ASK_CLARIFICATION",
    "RETURN_INVALID",
    "REWRITE_AND_RETRY",
    "ACCEPT_RESULT",
    "ABSTAIN",
]


class EvaluationSummary(BaseModel):
    """Decoupled Evaluator feedback contract consumed by PlannerComponent."""

    is_satisfactory: bool = False
    should_abstain: bool = False
    needs_retry: bool = False
    suggested_query: Optional[str] = None
    reason: Optional[str] = None


class PlannerDecision(BaseModel):
    """Deterministic next-step decision returned by PlannerComponent to the Main Agent."""

    action: PlannerAction
    query_to_use: Optional[str] = None
    reason: str
    attempt_number: int
    max_attempts: int
    can_retry: bool
    clarification_question: Optional[str] = None


def _normalize_query(text: str) -> str:
    return " ".join(text.strip().lower().split())


class PlannerComponent:
    """Stateless, deterministic Planner deciding the Main Agent's next action."""

    def __init__(self, *, max_attempts: int = 2):
        if isinstance(max_attempts, bool) or not isinstance(max_attempts, int) or max_attempts < 1:
            raise ValueError("max_attempts must be a positive integer (>= 1).")
        self.max_attempts = max_attempts

    def plan(
        self,
        query_understanding: QueryUnderstandingResult,
        *,
        evaluation: Optional[EvaluationSummary] = None,
        attempt_count: int = 0,
        tried_queries: Sequence[str] = (),
    ) -> PlannerDecision:
        """Determine the next action from QueryUnderstandingResult and optional EvaluationSummary."""
        if isinstance(attempt_count, bool) or not isinstance(attempt_count, int) or attempt_count < 0:
            raise ValueError("attempt_count must be a non-negative integer (>= 0).")

        # Initial planning before any Full RAG Tool call
        if evaluation is None:
            final_q = (query_understanding.final_query or "").strip()
            if not query_understanding.is_valid or not final_q:
                return PlannerDecision(
                    action="RETURN_INVALID",
                    query_to_use=None,
                    reason=query_understanding.rewrite_reason or "Query is invalid or empty.",
                    attempt_number=attempt_count,
                    max_attempts=self.max_attempts,
                    can_retry=False,
                )

            if query_understanding.clarification_needed:
                return PlannerDecision(
                    action="ASK_CLARIFICATION",
                    query_to_use=None,
                    reason=query_understanding.rewrite_reason or "Query requires user clarification.",
                    attempt_number=attempt_count,
                    max_attempts=self.max_attempts,
                    can_retry=False,
                    clarification_question=query_understanding.clarification_question,
                )

            if attempt_count >= self.max_attempts:
                return PlannerDecision(
                    action="ABSTAIN",
                    query_to_use=None,
                    reason="Maximum RAG attempt budget reached before initial call.",
                    attempt_number=attempt_count,
                    max_attempts=self.max_attempts,
                    can_retry=False,
                )

            next_attempt = attempt_count + 1
            return PlannerDecision(
                action="CALL_RAG",
                query_to_use=final_q,
                reason="Valid query ready for Full RAG Tool.",
                attempt_number=next_attempt,
                max_attempts=self.max_attempts,
                can_retry=next_attempt < self.max_attempts,
            )

        # Post-evaluation planning: should_abstain takes precedence over is_satisfactory
        if evaluation.should_abstain:
            return PlannerDecision(
                action="ABSTAIN",
                query_to_use=None,
                reason=evaluation.reason or "Evaluator recommended abstaining.",
                attempt_number=attempt_count,
                max_attempts=self.max_attempts,
                can_retry=False,
            )

        if evaluation.is_satisfactory:
            return PlannerDecision(
                action="ACCEPT_RESULT",
                query_to_use=None,
                reason=evaluation.reason or "Evaluator marked the RAG result as satisfactory.",
                attempt_number=attempt_count,
                max_attempts=self.max_attempts,
                can_retry=attempt_count < self.max_attempts,
            )

        if evaluation.needs_retry:
            if attempt_count >= self.max_attempts:
                return PlannerDecision(
                    action="ABSTAIN",
                    query_to_use=None,
                    reason="Retry budget exhausted; abstaining.",
                    attempt_number=attempt_count,
                    max_attempts=self.max_attempts,
                    can_retry=False,
                )

            suggested = evaluation.suggested_query.strip() if isinstance(evaluation.suggested_query, str) else ""
            if not suggested:
                return PlannerDecision(
                    action="ABSTAIN",
                    query_to_use=None,
                    reason="Retry requested without a non-empty suggested_query; abstaining.",
                    attempt_number=attempt_count,
                    max_attempts=self.max_attempts,
                    can_retry=False,
                )

            normalized_tried = {_normalize_query(q) for q in tried_queries if isinstance(q, str) and q.strip()}
            if _normalize_query(suggested) in normalized_tried:
                return PlannerDecision(
                    action="ABSTAIN",
                    query_to_use=None,
                    reason="Suggested retry query duplicates an already-tried query; abstaining.",
                    attempt_number=attempt_count,
                    max_attempts=self.max_attempts,
                    can_retry=False,
                )

            next_attempt = attempt_count + 1
            return PlannerDecision(
                action="REWRITE_AND_RETRY",
                query_to_use=suggested,
                reason=evaluation.reason or "Retrying Full RAG Tool with a distinct rewritten query.",
                attempt_number=next_attempt,
                max_attempts=self.max_attempts,
                can_retry=next_attempt < self.max_attempts,
            )

        return PlannerDecision(
            action="ABSTAIN",
            query_to_use=None,
            reason=evaluation.reason or "Evaluation was neither satisfactory nor retryable; abstaining.",
            attempt_number=attempt_count,
            max_attempts=self.max_attempts,
            can_retry=False,
        )
