import pytest

from app.agents.planner import EvaluationSummary, PlannerComponent
from app.agents.query_understanding import QueryUnderstandingResult


def _qu(
    *,
    original: str = "What is PCA?",
    final: str = "What is PCA?",
    is_valid: bool = True,
    clarification_needed: bool = False,
    clarification_question: str | None = None,
    needs_rewrite: bool = False,
) -> QueryUnderstandingResult:
    return QueryUnderstandingResult(
        original_query=original,
        final_query=final,
        intent="invalid_or_empty" if not is_valid else ("clarification_needed" if clarification_needed else "conceptual"),
        needs_rewrite=needs_rewrite,
        is_valid=is_valid,
        clarification_needed=clarification_needed,
        clarification_question=clarification_question,
    )


def test_initial_invalid_query_returns_return_invalid():
    planner = PlannerComponent()
    dec = planner.plan(_qu(original="", final="", is_valid=False))
    assert dec.action == "RETURN_INVALID"
    assert dec.query_to_use is None
    assert dec.can_retry is False


def test_initial_clarification_required_returns_ask_clarification():
    planner = PlannerComponent()
    dec = planner.plan(
        _qu(
            original="explain?",
            final="explain?",
            clarification_needed=True,
            clarification_question="Which concept would you like explained?",
        )
    )
    assert dec.action == "ASK_CLARIFICATION"
    assert dec.clarification_question == "Which concept would you like explained?"
    assert dec.query_to_use is None


def test_initial_valid_query_returns_call_rag_with_final_query():
    planner = PlannerComponent(max_attempts=2)
    dec = planner.plan(
        _qu(
            original="pca how work",
            final="How does Principal Component Analysis (PCA) work?",
            needs_rewrite=True,
        ),
        attempt_count=0,
    )
    assert dec.action == "CALL_RAG"
    assert dec.query_to_use == "How does Principal Component Analysis (PCA) work?"
    assert dec.attempt_number == 1
    assert dec.max_attempts == 2
    assert dec.can_retry is True


def test_satisfactory_evaluation_returns_accept_result():
    planner = PlannerComponent()
    dec = planner.plan(
        _qu(),
        evaluation=EvaluationSummary(is_satisfactory=True, reason="Grounded and complete."),
        attempt_count=1,
        tried_queries=["What is PCA?"],
    )
    assert dec.action == "ACCEPT_RESULT"
    assert dec.query_to_use is None


def test_evaluator_abstention_returns_abstain():
    planner = PlannerComponent()
    dec = planner.plan(
        _qu(),
        evaluation=EvaluationSummary(should_abstain=True, reason="Out-of-scope query."),
        attempt_count=1,
        tried_queries=["What is PCA?"],
    )
    assert dec.action == "ABSTAIN"
    assert dec.can_retry is False


def test_contradictory_evaluator_gives_should_abstain_precedence():
    planner = PlannerComponent()
    dec = planner.plan(
        _qu(),
        evaluation=EvaluationSummary(
            should_abstain=True,
            is_satisfactory=True,
            needs_retry=True,
            suggested_query="Alternative query",
        ),
        attempt_count=1,
        tried_queries=["What is PCA?"],
    )
    assert dec.action == "ABSTAIN"


def test_successful_retry_strips_suggested_query_and_increments_attempt():
    planner = PlannerComponent(max_attempts=2)
    dec = planner.plan(
        _qu(),
        evaluation=EvaluationSummary(
            needs_retry=True,
            suggested_query="  Principal Component Analysis dimensionality reduction  ",
        ),
        attempt_count=1,
        tried_queries=["What is PCA?"],
    )
    assert dec.action == "REWRITE_AND_RETRY"
    assert dec.query_to_use == "Principal Component Analysis dimensionality reduction"
    assert dec.attempt_number == 2
    assert dec.can_retry is False


def test_retry_budget_exhaustion_abstains():
    planner = PlannerComponent(max_attempts=2)
    dec = planner.plan(
        _qu(),
        evaluation=EvaluationSummary(needs_retry=True, suggested_query="Another distinct query"),
        attempt_count=2,
        tried_queries=["What is PCA?", "Principal Component Analysis dimensionality reduction"],
    )
    assert dec.action == "ABSTAIN"
    assert dec.can_retry is False


def test_duplicate_suggested_query_with_case_and_whitespace_diff_abstains():
    planner = PlannerComponent(max_attempts=2)
    dec = planner.plan(
        _qu(),
        evaluation=EvaluationSummary(needs_retry=True, suggested_query="  what   IS   pca? "),
        attempt_count=1,
        tried_queries=["What is PCA?"],
    )
    assert dec.action == "ABSTAIN"


def test_empty_or_none_suggested_query_abstains():
    planner = PlannerComponent(max_attempts=2)
    for bad in (None, "", "   "):
        dec = planner.plan(
            _qu(),
            evaluation=EvaluationSummary(needs_retry=True, suggested_query=bad),
            attempt_count=1,
            tried_queries=["What is PCA?"],
        )
        assert dec.action == "ABSTAIN"


def test_invalid_max_attempts_and_negative_attempt_count_raise():
    with pytest.raises(ValueError, match="max_attempts"):
        PlannerComponent(max_attempts=0)
    with pytest.raises(ValueError, match="max_attempts"):
        PlannerComponent(max_attempts=True)  # type: ignore[arg-type]

    planner = PlannerComponent(max_attempts=2)
    with pytest.raises(ValueError, match="attempt_count"):
        planner.plan(_qu(), attempt_count=-1)
    with pytest.raises(ValueError, match="attempt_count"):
        planner.plan(_qu(), attempt_count=False)  # type: ignore[arg-type]
