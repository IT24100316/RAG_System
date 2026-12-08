from unittest.mock import MagicMock

from app.agents import (
    AnswerEvaluatorResult,
    MainAgent,
    PlannerComponent,
    PlannerDecision,
    QueryUnderstandingResult,
)
from app.core.config import Settings
from app.services.llm_service import FALLBACK_ANSWER
from app.tools.full_rag_tool import FullRAGToolResult, ToolCitation, ToolEvidenceChunk


def _qu(
    *,
    original: str = "How does PCA reduce dimensionality?",
    final: str = "How does PCA reduce dimensionality?",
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


def _rag_ok(
    *,
    original_question: str = "How does PCA reduce dimensionality?",
    executed_query: str = "How does PCA reduce dimensionality?",
    answer: str = "PCA projects data onto orthogonal principal components [Lecture_04.pdf, Page 3].",
    used_fallback: bool = False,
) -> FullRAGToolResult:
    chunk = ToolEvidenceChunk(
        document_id="doc-1",
        ingestion_run_id="run-1",
        filename="Lecture_04.pdf",
        page_number=3,
        chunk_index=0,
        total_pages=10,
        text="PCA projects data onto orthogonal principal components.",
        score=0.88,
    )
    citation = ToolCitation(
        document_id="doc-1",
        filename="Lecture_04.pdf",
        page_number=3,
        chunk_index=0,
        score=0.88,
        snippet="PCA projects data onto orthogonal principal components.",
    )
    return FullRAGToolResult(
        original_question=original_question,
        executed_query=executed_query,
        answer=answer,
        citations=[citation] if not used_fallback else [],
        retrieved_chunks=[chunk] if not used_fallback else [],
        citation_count=0 if used_fallback else 1,
        similarity_scores=[0.88] if not used_fallback else [],
        top_score=0.88 if not used_fallback else None,
        used_fallback=used_fallback,
        retrieved_chunks_count=0 if used_fallback else 1,
        success=True,
    )


def _eval_ok() -> AnswerEvaluatorResult:
    return AnswerEvaluatorResult(
        overall_status="satisfactory",
        is_satisfactory=True,
        should_abstain=False,
        needs_retry=False,
        reason="Grounded and complete.",
        retrieval_sufficiency="sufficient",
        fallback_correct=True,
    )


def _eval_retry(suggested_query: str) -> AnswerEvaluatorResult:
    return AnswerEvaluatorResult(
        overall_status="retry",
        is_satisfactory=False,
        should_abstain=False,
        needs_retry=True,
        suggested_query=suggested_query,
        reason="Try more specific terminology.",
        retrieval_sufficiency="insufficient",
        fallback_correct=False,
    )


def _eval_abstain(reason: str = "No supporting evidence.") -> AnswerEvaluatorResult:
    return AnswerEvaluatorResult(
        overall_status="abstain",
        is_satisfactory=False,
        should_abstain=True,
        needs_retry=False,
        reason=reason,
        retrieval_sufficiency="empty",
        fallback_correct=True,
    )


def _make_agent(
    *,
    qu=None,
    planner=None,
    rag_tool=None,
    evaluator=None,
    settings=None,
) -> MainAgent:
    return MainAgent(
        query_understanding=qu or MagicMock(),
        planner=planner or PlannerComponent(max_attempts=2),
        rag_tool=rag_tool or MagicMock(),
        evaluator=evaluator or MagicMock(),
        settings=settings or Settings(_env_file=None, GEMINI_API_KEY="secret-key"),
    )


def test_1_invalid_query_returns_invalid_without_rag_call():
    qu = MagicMock()
    qu.analyze.return_value = _qu(original="???", final="", is_valid=False)
    rag_tool = MagicMock()
    evaluator = MagicMock()
    agent = _make_agent(qu=qu, rag_tool=rag_tool, evaluator=evaluator)

    res = agent.run(MagicMock(), "???")

    assert res.status == "invalid_query"
    assert res.attempts_used == 0
    rag_tool.run.assert_not_called()
    evaluator.evaluate.assert_not_called()


def test_2_clarification_request_skips_rag_and_evaluator():
    qu = MagicMock()
    qu.analyze.return_value = _qu(
        original="explain?",
        final="explain?",
        clarification_needed=True,
        clarification_question="Which concept would you like explained?",
    )
    rag_tool = MagicMock()
    evaluator = MagicMock()
    agent = _make_agent(qu=qu, rag_tool=rag_tool, evaluator=evaluator)

    res = agent.run(MagicMock(), "explain?")

    assert res.status == "clarification_needed"
    assert res.clarification_question == "Which concept would you like explained?"
    assert res.attempts_used == 0
    rag_tool.run.assert_not_called()
    evaluator.evaluate.assert_not_called()


def test_3_successful_initial_rag_attempt():
    qu = MagicMock()
    qu.analyze.return_value = _qu()
    rag_tool = MagicMock()
    rag_tool.run.return_value = _rag_ok()
    evaluator = MagicMock()
    evaluator.evaluate.return_value = _eval_ok()
    db = MagicMock()
    agent = _make_agent(qu=qu, rag_tool=rag_tool, evaluator=evaluator)

    res = agent.run(db, "How does PCA reduce dimensionality?")

    assert res.status == "answered"
    assert res.original_question == "How does PCA reduce dimensionality?"
    assert res.final_query == "How does PCA reduce dimensionality?"
    assert res.attempts_used == 1
    assert res.tried_queries == ["How does PCA reduce dimensionality?"]
    assert len(res.citations) == 1
    rag_tool.run.assert_called_once_with(
        db,
        "How does PCA reduce dimensionality?",
        original_question="How does PCA reduce dimensionality?",
    )


def test_4_query_rewrite_before_rag_execution_preserves_original_question():
    qu = MagicMock()
    qu.analyze.return_value = _qu(
        original="pca how work",
        final="How does Principal Component Analysis (PCA) work?",
        needs_rewrite=True,
    )
    rag_tool = MagicMock()
    rag_tool.run.return_value = _rag_ok(
        original_question="pca how work",
        executed_query="How does Principal Component Analysis (PCA) work?",
    )
    evaluator = MagicMock()
    evaluator.evaluate.return_value = _eval_ok()
    db = MagicMock()
    agent = _make_agent(qu=qu, rag_tool=rag_tool, evaluator=evaluator)

    res = agent.run(db, "pca how work")

    assert res.status == "answered"
    assert res.original_question == "pca how work"
    assert res.final_query == "How does Principal Component Analysis (PCA) work?"
    rag_tool.run.assert_called_once_with(
        db,
        "How does Principal Component Analysis (PCA) work?",
        original_question="pca how work",
    )


def test_5_and_6_and_15_successful_retry_preserves_original_question_and_tried_queries():
    qu = MagicMock()
    qu.analyze.return_value = _qu(
        original="pca variance",
        final="PCA variance",
        needs_rewrite=True,
    )
    rag_tool = MagicMock()
    rag_tool.run.side_effect = [
        _rag_ok(
            original_question="pca variance",
            executed_query="PCA variance",
            answer="Incomplete answer.",
        ),
        _rag_ok(
            original_question="pca variance",
            executed_query="Principal Component Analysis explained variance ratio",
            answer="PCA maximizes explained variance along principal components [Lecture_04.pdf, Page 3].",
        ),
    ]
    evaluator = MagicMock()
    evaluator.evaluate.side_effect = [
        _eval_retry("Principal Component Analysis explained variance ratio"),
        _eval_ok(),
    ]
    db = MagicMock()
    agent = _make_agent(qu=qu, rag_tool=rag_tool, evaluator=evaluator)

    res = agent.run(db, "pca variance")

    assert res.status == "answered"
    assert res.original_question == "pca variance"
    assert res.final_query == "Principal Component Analysis explained variance ratio"
    assert res.attempts_used == 2
    assert res.tried_queries == [
        "PCA variance",
        "Principal Component Analysis explained variance ratio",
    ]
    assert rag_tool.run.call_count == 2
    for call in rag_tool.run.call_args_list:
        assert call.kwargs["original_question"] == "pca variance"


def test_7_duplicate_query_prevention_enforced_by_planner():
    qu = MagicMock()
    qu.analyze.return_value = _qu()
    rag_tool = MagicMock()
    rag_tool.run.return_value = _rag_ok(answer="Incomplete.")
    evaluator = MagicMock()
    evaluator.evaluate.return_value = _eval_retry("  how does   pca reduce dimensionality? ")
    agent = _make_agent(qu=qu, rag_tool=rag_tool, evaluator=evaluator)

    res = agent.run(MagicMock(), "How does PCA reduce dimensionality?")

    assert res.status == "abstained"
    assert res.attempts_used == 1
    assert res.used_fallback is True
    assert res.answer == FALLBACK_ANSWER
    rag_tool.run.assert_called_once()


def test_8_max_attempts_enforcement_stops_retries():
    qu = MagicMock()
    qu.analyze.return_value = _qu()
    rag_tool = MagicMock()
    rag_tool.run.side_effect = [
        _rag_ok(executed_query="How does PCA reduce dimensionality?", answer="Weak 1"),
        _rag_ok(executed_query="PCA orthogonal projection", answer="Weak 2"),
    ]
    evaluator = MagicMock()
    evaluator.evaluate.side_effect = [
        _eval_retry("PCA orthogonal projection"),
        _eval_retry("PCA covariance eigenvectors"),
    ]
    agent = _make_agent(
        qu=qu,
        planner=PlannerComponent(max_attempts=2),
        rag_tool=rag_tool,
        evaluator=evaluator,
    )

    res = agent.run(MagicMock(), "How does PCA reduce dimensionality?")

    assert res.status == "abstained"
    assert res.attempts_used == 2
    assert res.answer == FALLBACK_ANSWER
    assert rag_tool.run.call_count == 2


def test_9_evaluator_abstention_returns_safe_abstained_result():
    qu = MagicMock()
    qu.analyze.return_value = _qu()
    rag_tool = MagicMock()
    rag_tool.run.return_value = _rag_ok(answer=FALLBACK_ANSWER, used_fallback=True)
    evaluator = MagicMock()
    evaluator.evaluate.return_value = _eval_abstain()
    agent = _make_agent(qu=qu, rag_tool=rag_tool, evaluator=evaluator)

    res = agent.run(MagicMock(), "How does PCA reduce dimensionality?")

    assert res.status == "abstained"
    assert res.used_fallback is True
    assert res.answer == FALLBACK_ANSWER
    assert res.citations == []


def test_10_full_rag_tool_failure_result_abstains_without_unverified_answer():
    qu = MagicMock()
    qu.analyze.return_value = _qu()
    rag_tool = MagicMock()
    rag_tool.run.return_value = FullRAGToolResult(
        original_question="How does PCA reduce dimensionality?",
        executed_query="How does PCA reduce dimensionality?",
        answer="",
        success=False,
        error_type="QdrantServiceError",
        error_message="Vector store unavailable",
    )
    evaluator = MagicMock()
    evaluator.evaluate.return_value = AnswerEvaluatorResult(
        overall_status="error",
        is_satisfactory=False,
        should_abstain=True,
        needs_retry=False,
        reason="Tool execution failed; abstaining.",
        retrieval_sufficiency="empty",
        fallback_correct=False,
    )
    agent = _make_agent(qu=qu, rag_tool=rag_tool, evaluator=evaluator)

    res = agent.run(MagicMock(), "How does PCA reduce dimensionality?")

    assert res.status == "abstained"
    assert res.used_fallback is True
    assert res.answer == FALLBACK_ANSWER
    assert res.citations == []


def test_11_query_understanding_unexpected_exception_returns_sanitized_error():
    qu = MagicMock()
    qu.analyze.side_effect = RuntimeError("Boom with super-secret-key")
    agent = _make_agent(
        qu=qu,
        settings=Settings(_env_file=None, GEMINI_API_KEY="super-secret-key"),
    )

    res = agent.run(MagicMock(), "How does PCA reduce dimensionality?")

    assert res.status == "error"
    assert res.used_fallback is True
    assert res.answer == FALLBACK_ANSWER
    assert "super-secret-key" not in (res.reason or "")
    assert "[REDACTED]" in (res.reason or "")


def test_12_evaluator_unexpected_exception_returns_sanitized_error():
    qu = MagicMock()
    qu.analyze.return_value = _qu()
    rag_tool = MagicMock()
    rag_tool.run.return_value = _rag_ok()
    evaluator = MagicMock()
    evaluator.evaluate.side_effect = RuntimeError("Eval crash with super-secret-key")
    agent = _make_agent(
        qu=qu,
        rag_tool=rag_tool,
        evaluator=evaluator,
        settings=Settings(_env_file=None, GEMINI_API_KEY="super-secret-key"),
    )

    res = agent.run(MagicMock(), "How does PCA reduce dimensionality?")

    assert res.status == "error"
    assert res.used_fallback is True
    assert res.answer == FALLBACK_ANSWER
    assert res.citations == []
    assert "super-secret-key" not in (res.reason or "")
    assert "[REDACTED]" in (res.reason or "")


def test_13_initial_planner_abstain_action_handled():
    qu = MagicMock()
    qu.analyze.return_value = _qu()
    planner = MagicMock()
    planner.max_attempts = 2
    planner.plan.return_value = PlannerDecision(
        action="ABSTAIN",
        query_to_use=None,
        reason="Budget exhausted before initial call.",
        attempt_number=0,
        max_attempts=2,
        can_retry=False,
    )
    rag_tool = MagicMock()
    agent = _make_agent(qu=qu, planner=planner, rag_tool=rag_tool)

    res = agent.run(MagicMock(), "How does PCA reduce dimensionality?")

    assert res.status == "abstained"
    assert res.answer == FALLBACK_ANSWER
    rag_tool.run.assert_not_called()


def test_14_defensive_loop_protection_stops_runaway_planner():
    qu = MagicMock()
    qu.analyze.return_value = _qu()
    planner = MagicMock()
    planner.max_attempts = 2
    planner.plan.side_effect = [
        PlannerDecision(
            action="CALL_RAG",
            query_to_use="Q1",
            reason="Initial call",
            attempt_number=1,
            max_attempts=2,
            can_retry=True,
        ),
        PlannerDecision(
            action="REWRITE_AND_RETRY",
            query_to_use="Q2",
            reason="Retry 1",
            attempt_number=2,
            max_attempts=2,
            can_retry=False,
        ),
        PlannerDecision(
            action="REWRITE_AND_RETRY",
            query_to_use="Q3",
            reason="Runaway retry",
            attempt_number=3,
            max_attempts=2,
            can_retry=False,
        ),
    ]
    rag_tool = MagicMock()
    rag_tool.run.return_value = _rag_ok()
    evaluator = MagicMock()
    evaluator.evaluate.return_value = _eval_retry("Q2")
    agent = _make_agent(qu=qu, planner=planner, rag_tool=rag_tool, evaluator=evaluator)

    res = agent.run(MagicMock(), "How does PCA reduce dimensionality?")

    assert res.status == "abstained"
    assert res.attempts_used == 2
    assert res.answer == FALLBACK_ANSWER
    assert rag_tool.run.call_count == 2


def test_15_main_agent_forwards_conversation_context_to_qu_and_rag_including_retries():
    from app.schemas.memory import ConversationContext, ConversationTurnContext

    ctx = ConversationContext(
        summary_text="Discussed PCA variance retention.",
        recent_turns=[
            ConversationTurnContext(
                user_content="What is PCA?",
                assistant_content="PCA reduces dimensionality [Lecture_04.pdf, Page 3].",
            )
        ],
    )
    qu = MagicMock()
    qu.analyze.return_value = _qu(
        original="What about its limitations?",
        final="What are the limitations of Principal Component Analysis?",
        needs_rewrite=True,
    )
    planner = PlannerComponent(max_attempts=2)
    rag_tool = MagicMock()
    rag_tool.run.side_effect = [
        _rag_ok(
            original_question="What about its limitations?",
            executed_query="What are the limitations of Principal Component Analysis?",
        ),
        _rag_ok(
            original_question="What about its limitations?",
            executed_query="PCA drawbacks and assumptions",
        ),
    ]
    evaluator = MagicMock()
    evaluator.evaluate.side_effect = [
        _eval_retry("PCA drawbacks and assumptions"),
        _eval_ok(),
    ]
    agent = _make_agent(qu=qu, planner=planner, rag_tool=rag_tool, evaluator=evaluator)
    db = MagicMock()

    res = agent.run(
        db,
        "What about its limitations?",
        conversation_context=ctx,
    )

    assert res.status == "answered"
    assert res.attempts_used == 2
    qu.analyze.assert_called_once_with(
        "What about its limitations?",
        conversation_context=ctx,
    )
    assert rag_tool.run.call_count == 2
    for call in rag_tool.run.call_args_list:
        assert call.kwargs["conversation_context"] == ctx
    assert evaluator.evaluate.call_count == 2


def test_16_main_agent_without_context_preserves_stateless_calls():
    qu = MagicMock()
    qu.analyze.return_value = _qu()
    rag_tool = MagicMock()
    rag_tool.run.return_value = _rag_ok()
    evaluator = MagicMock()
    evaluator.evaluate.return_value = _eval_ok()
    agent = _make_agent(qu=qu, rag_tool=rag_tool, evaluator=evaluator)
    db = MagicMock()

    res = agent.run(db, "How does PCA reduce dimensionality?")

    assert res.status == "answered"
    qu.analyze.assert_called_once_with("How does PCA reduce dimensionality?")
    rag_tool.run.assert_called_once_with(
        db,
        "How does PCA reduce dimensionality?",
        original_question="How does PCA reduce dimensionality?",
    )
