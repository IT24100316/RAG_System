import json
from types import SimpleNamespace

from app.agents import (
    AnswerEvaluator,
    AnswerEvaluatorResult,
    PlannerComponent,
    QueryUnderstandingResult,
)
from app.core.config import Settings
from app.tools.full_rag_tool import FullRAGToolResult, ToolCitation, ToolEvidenceChunk


class _FakeGenModels:
    def __init__(self, fn):
        self._fn = fn
        self.calls: list[dict] = []

    def generate_content(self, *, model: str, contents: str, config):
        self.calls.append({"model": model, "contents": contents, "config": config})
        return self._fn(model=model, contents=contents, config=config)


class _FakeGenAIClient:
    def __init__(self, fn):
        self.models = _FakeGenModels(fn)


def _chunk(
    *,
    filename: str = "Lecture_04.pdf",
    page_number: int = 3,
    chunk_index: int = 0,
    text: str = "Principal Component Analysis (PCA) reduces dimensionality by projecting data onto orthogonal principal components.",
    score: float = 0.84,
) -> ToolEvidenceChunk:
    return ToolEvidenceChunk(
        document_id="doc-1",
        ingestion_run_id="run-1",
        filename=filename,
        page_number=page_number,
        chunk_index=chunk_index,
        total_pages=10,
        text=text,
        score=score,
    )


def _rag_result(
    *,
    original_question: str = "How does PCA reduce dimensionality?",
    executed_query: str = "How does PCA reduce dimensionality?",
    answer: str = "PCA reduces dimensionality by projecting data onto orthogonal principal components [Lecture_04.pdf, Page 3].",
    chunks: list[ToolEvidenceChunk] | None = None,
    used_fallback: bool = False,
    success: bool = True,
    error_type: str | None = None,
    error_message: str | None = None,
) -> FullRAGToolResult:
    resolved_chunks = [_chunk()] if chunks is None else chunks
    citations = [
        ToolCitation(
            document_id=ch.document_id,
            filename=ch.filename,
            page_number=ch.page_number,
            chunk_index=ch.chunk_index,
            score=ch.score,
            snippet=ch.text[:120],
        )
        for ch in resolved_chunks
    ]
    scores = [ch.score for ch in resolved_chunks]
    return FullRAGToolResult(
        original_question=original_question,
        executed_query=executed_query,
        answer=answer,
        citations=citations,
        retrieved_chunks=resolved_chunks,
        citation_count=len(citations),
        similarity_scores=scores,
        top_score=max(scores) if scores else None,
        used_fallback=used_fallback,
        retrieved_chunks_count=len(resolved_chunks),
        model="gemini-3.5-flash-lite",
        temperature=0.0,
        success=success,
        error_type=error_type,
        error_message=error_message,
    )


def _llm_payload(**overrides) -> dict:
    base = {
        "rewrite_drift_detected": False,
        "answer_relevance_score": 5,
        "answer_relevant": True,
        "evidence_relevance_score": 5,
        "evidence_relevant": True,
        "groundedness_score": 5,
        "unsupported_claims": [],
        "partially_supported_claims": [],
        "citations_support_claims": True,
        "contains_factual_claims": True,
        "unsupported_citation_claims": [],
        "retrieval_sufficiency": "sufficient",
        "contradictions_found": False,
        "completeness_score": 5,
        "missing_aspects": [],
        "fallback_correct": True,
        "should_abstain": False,
        "needs_retry": False,
        "suggested_query": None,
        "reason": "Answer is relevant, complete, grounded, and properly cited.",
    }
    base.update(overrides)
    return base


def _qu(original: str = "How does PCA reduce dimensionality?") -> QueryUnderstandingResult:
    return QueryUnderstandingResult(
        original_query=original,
        final_query=original,
        intent="conceptual",
        needs_rewrite=False,
        is_valid=True,
    )


def test_1_satisfactory_grounded_cited_answer_is_accepted():
    fake_client = _FakeGenAIClient(
        lambda **kw: SimpleNamespace(text=json.dumps(_llm_payload()))
    )
    settings = Settings(_env_file=None, GEMINI_API_KEY="secret-key")
    evaluator = AnswerEvaluator(settings=settings, client=fake_client)

    res = evaluator.evaluate(_rag_result())

    assert res.overall_status == "satisfactory"
    assert res.is_satisfactory is True
    assert res.should_abstain is False
    assert res.needs_retry is False
    assert res.citation_support_valid is True
    assert res.mismatched_citation_refs == []
    assert res.used_llm is True
    assert res.uncertainty is False
    assert res.model == settings.GEMINI_LLM_MODEL
    assert fake_client.models.calls[0]["config"].temperature == 0.0
    assert fake_client.models.calls[0]["config"].response_mime_type == "application/json"

    planner = PlannerComponent()
    decision = planner.plan(_qu(), evaluation=res.to_evaluation_summary(), attempt_count=1)
    assert decision.action == "ACCEPT_RESULT"


def test_2_empty_evidence_with_fallback_abstains_with_zero_gemini_calls():
    fake_client = _FakeGenAIClient(
        lambda **kw: (_ for _ in ()).throw(AssertionError("Gemini must not be called"))
    )
    settings = Settings(_env_file=None, GEMINI_API_KEY="secret-key")
    evaluator = AnswerEvaluator(settings=settings, client=fake_client)

    res = evaluator.evaluate(
        _rag_result(
            answer="I could not find relevant information in the provided documents.",
            chunks=[],
            used_fallback=True,
        )
    )

    assert res.overall_status == "abstain"
    assert res.is_satisfactory is False
    assert res.should_abstain is True
    assert res.needs_retry is False
    assert res.retrieval_sufficiency == "empty"
    assert res.fallback_correct is True
    assert res.used_llm is False
    assert len(fake_client.models.calls) == 0


def test_3_empty_evidence_without_fallback_flags_incorrect_fallback_and_abstains():
    fake_client = _FakeGenAIClient(
        lambda **kw: (_ for _ in ()).throw(AssertionError("Gemini must not be called"))
    )
    settings = Settings(_env_file=None, GEMINI_API_KEY="secret-key")
    evaluator = AnswerEvaluator(settings=settings, client=fake_client)

    res = evaluator.evaluate(
        _rag_result(
            answer="PCA is a clustering algorithm.",
            chunks=[],
            used_fallback=False,
        )
    )

    assert res.overall_status == "abstain"
    assert res.is_satisfactory is False
    assert res.should_abstain is True
    assert res.needs_retry is False
    assert res.retrieval_sufficiency == "empty"
    assert res.fallback_correct is False
    assert res.used_llm is False
    assert len(fake_client.models.calls) == 0


def test_4_non_empty_evidence_with_fallback_can_retry_or_abstain():
    settings = Settings(_env_file=None, GEMINI_API_KEY="secret-key")

    # Case 4a: LLM recommends retry with distinct suggested_query
    retry_client = _FakeGenAIClient(
        lambda **kw: SimpleNamespace(
            text=json.dumps(
                _llm_payload(
                    answer_relevance_score=1,
                    answer_relevant=False,
                    evidence_relevance_score=2,
                    evidence_relevant=False,
                    groundedness_score=5,
                    retrieval_sufficiency="insufficient",
                    completeness_score=1,
                    fallback_correct=False,
                    should_abstain=False,
                    needs_retry=True,
                    suggested_query="Principal Component Analysis dimensionality reduction orthogonal projection",
                    reason="Fallback occurred because query phrasing missed exact terminology in chunks.",
                )
            )
        )
    )
    res_retry = AnswerEvaluator(settings=settings, client=retry_client).evaluate(
        _rag_result(
            answer="I could not find relevant information in the provided documents.",
            used_fallback=True,
        )
    )
    assert res_retry.overall_status == "retry"
    assert res_retry.is_satisfactory is False
    assert res_retry.needs_retry is True
    assert res_retry.should_abstain is False
    assert res_retry.fallback_correct is False
    assert res_retry.suggested_query == "Principal Component Analysis dimensionality reduction orthogonal projection"

    # Case 4b: Chunks genuinely lack the answer -> fallback_correct=True, abstain
    abstain_client = _FakeGenAIClient(
        lambda **kw: SimpleNamespace(
            text=json.dumps(
                _llm_payload(
                    answer_relevance_score=1,
                    answer_relevant=False,
                    evidence_relevance_score=2,
                    evidence_relevant=False,
                    groundedness_score=5,
                    retrieval_sufficiency="insufficient",
                    completeness_score=1,
                    fallback_correct=True,
                    should_abstain=True,
                    needs_retry=False,
                    suggested_query=None,
                    reason="Retrieved chunks do not contain the requested information; fallback was appropriate.",
                )
            )
        )
    )
    res_abstain = AnswerEvaluator(settings=settings, client=abstain_client).evaluate(
        _rag_result(
            answer="I could not find relevant information in the provided documents.",
            used_fallback=True,
        )
    )
    assert res_abstain.overall_status == "abstain"
    assert res_abstain.is_satisfactory is False
    assert res_abstain.should_abstain is True
    assert res_abstain.needs_retry is False
    assert res_abstain.fallback_correct is True


def test_5_matching_citation_ref_fails_when_llm_flags_semantic_unsupported_claim():
    fake_client = _FakeGenAIClient(
        lambda **kw: SimpleNamespace(
            text=json.dumps(
                _llm_payload(
                    citations_support_claims=False,
                    unsupported_citation_claims=["Claimed PCA uses k-means clustering, which is not in Lecture_04.pdf Page 3."],
                    should_abstain=True,
                    needs_retry=False,
                    reason="Citation reference exists, but the cited page does not support the claim.",
                )
            )
        )
    )
    settings = Settings(_env_file=None, GEMINI_API_KEY="secret-key")
    evaluator = AnswerEvaluator(settings=settings, client=fake_client)

    res = evaluator.evaluate(_rag_result())

    assert res.mismatched_citation_refs == []
    assert res.citation_support_valid is False
    assert res.is_satisfactory is False
    assert len(res.unsupported_citation_claims) == 1


def test_6_mismatched_inline_citation_reference_caught_deterministically():
    fake_client = _FakeGenAIClient(
        lambda **kw: SimpleNamespace(text=json.dumps(_llm_payload()))
    )
    settings = Settings(_env_file=None, GEMINI_API_KEY="secret-key")
    evaluator = AnswerEvaluator(settings=settings, client=fake_client)

    res = evaluator.evaluate(
        _rag_result(
            answer="PCA reduces dimensionality [NonExistent.pdf, Page 99].",
        )
    )

    assert res.mismatched_citation_refs == ["[NonExistent.pdf, Page 99]"]
    assert res.citation_support_valid is False
    assert res.is_satisfactory is False


def test_7_unsupported_claims_partially_grounded_incomplete_or_irrelevant_blocked():
    settings = Settings(_env_file=None, GEMINI_API_KEY="secret-key")

    scenarios = [
        _llm_payload(
            groundedness_score=2,
            unsupported_claims=["Added external claim not in chunks."],
            should_abstain=True,
        ),
        _llm_payload(
            groundedness_score=3,
            partially_supported_claims=["Overstated variance retention guarantee."],
            should_abstain=True,
        ),
        _llm_payload(
            completeness_score=2,
            missing_aspects=["Did not mention orthogonal projection."],
            needs_retry=True,
            suggested_query="PCA orthogonal principal components projection",
        ),
        _llm_payload(
            answer_relevance_score=2,
            answer_relevant=False,
            should_abstain=True,
        ),
    ]

    for payload in scenarios:
        fake_client = _FakeGenAIClient(
            lambda p=payload, **kw: SimpleNamespace(text=json.dumps(p))
        )
        res = AnswerEvaluator(settings=settings, client=fake_client).evaluate(_rag_result())
        assert res.is_satisfactory is False


def test_8_contradictory_evidence_abstains_without_retry():
    fake_client = _FakeGenAIClient(
        lambda **kw: SimpleNamespace(
            text=json.dumps(
                _llm_payload(
                    retrieval_sufficiency="contradictory",
                    contradictions_found=True,
                    should_abstain=True,
                    needs_retry=False,
                    suggested_query=None,
                    reason="Retrieved sources contain conflicting statements.",
                )
            )
        )
    )
    settings = Settings(_env_file=None, GEMINI_API_KEY="secret-key")
    evaluator = AnswerEvaluator(settings=settings, client=fake_client)

    res = evaluator.evaluate(_rag_result())

    assert res.contradictions_found is True
    assert res.retrieval_sufficiency == "contradictory"
    assert res.is_satisfactory is False
    assert res.should_abstain is True
    assert res.needs_retry is False
    assert res.overall_status == "abstain"


def test_9_query_rewriting_drift_blocks_acceptance():
    fake_client = _FakeGenAIClient(
        lambda **kw: SimpleNamespace(
            text=json.dumps(
                _llm_payload(
                    rewrite_drift_detected=True,
                    needs_retry=True,
                    suggested_query="How does PCA reduce dimensionality?",
                    reason="Executed query drifted to LDA instead of PCA.",
                )
            )
        )
    )
    settings = Settings(_env_file=None, GEMINI_API_KEY="secret-key")
    evaluator = AnswerEvaluator(settings=settings, client=fake_client)

    res = evaluator.evaluate(
        _rag_result(
            original_question="How does PCA reduce dimensionality?",
            executed_query="How does LDA classify data?",
        )
    )

    assert res.rewrite_drift_detected is True
    assert res.is_satisfactory is False
    assert res.overall_status == "retry"


def test_10_tool_error_abstains_with_zero_gemini_calls():
    fake_client = _FakeGenAIClient(
        lambda **kw: (_ for _ in ()).throw(AssertionError("Gemini must not be called"))
    )
    settings = Settings(_env_file=None, GEMINI_API_KEY="secret-key")
    evaluator = AnswerEvaluator(settings=settings, client=fake_client)

    res = evaluator.evaluate(
        _rag_result(
            answer="",
            chunks=[],
            success=False,
            error_type="QdrantServiceError",
            error_message="Qdrant connection refused",
        )
    )

    assert res.overall_status == "error"
    assert res.is_satisfactory is False
    assert res.should_abstain is True
    assert res.needs_retry is False
    assert res.fallback_correct is False
    assert res.used_llm is False
    assert len(fake_client.models.calls) == 0


def test_11_fail_safe_on_malformed_missing_invalid_inconsistent_and_api_errors():
    settings = Settings(_env_file=None, GEMINI_API_KEY="super-secret-api-key")

    # 11a: Malformed JSON
    malformed_client = _FakeGenAIClient(lambda **kw: SimpleNamespace(text="{not-json"))
    res_malformed = AnswerEvaluator(settings=settings, client=malformed_client).evaluate(_rag_result())
    assert res_malformed.overall_status == "error"
    assert res_malformed.is_satisfactory is False
    assert res_malformed.should_abstain is True
    assert res_malformed.uncertainty is True
    assert res_malformed.used_llm is True

    # 11b: Missing required field
    incomplete = _llm_payload()
    del incomplete["groundedness_score"]
    missing_client = _FakeGenAIClient(lambda **kw: SimpleNamespace(text=json.dumps(incomplete)))
    res_missing = AnswerEvaluator(settings=settings, client=missing_client).evaluate(_rag_result())
    assert res_missing.overall_status == "error"
    assert res_missing.is_satisfactory is False
    assert res_missing.should_abstain is True
    assert res_missing.uncertainty is True

    # 11c: Out-of-range score (0 and 6)
    for bad_score in (0, 6):
        bad_client = _FakeGenAIClient(
            lambda s=bad_score, **kw: SimpleNamespace(
                text=json.dumps(_llm_payload(groundedness_score=s))
            )
        )
        res_bad = AnswerEvaluator(settings=settings, client=bad_client).evaluate(_rag_result())
        assert res_bad.overall_status == "error"
        assert res_bad.is_satisfactory is False
        assert res_bad.should_abstain is True
        assert res_bad.uncertainty is True

    # 11d: Inconsistent LLM JSON (is_satisfactory=True with unsupported_claims)
    inconsistent_client = _FakeGenAIClient(
        lambda **kw: SimpleNamespace(
            text=json.dumps(
                _llm_payload(
                    is_satisfactory=True,
                    unsupported_claims=["Fabricated claim."],
                )
            )
        )
    )
    res_inconsistent = AnswerEvaluator(settings=settings, client=inconsistent_client).evaluate(_rag_result())
    assert res_inconsistent.overall_status == "error"
    assert res_inconsistent.is_satisfactory is False
    assert res_inconsistent.should_abstain is True
    assert res_inconsistent.uncertainty is True

    # 11e: Gemini timeout/API failure with secret redaction
    sleeps: list[float] = []
    failing_client = _FakeGenAIClient(
        lambda **kw: (_ for _ in ()).throw(TimeoutError("Request timed out for key=super-secret-api-key"))
    )
    res_err = AnswerEvaluator(
        settings=settings,
        client=failing_client,
        max_retries=1,
        base_retry_delay_sec=0.5,
        sleep_fn=sleeps.append,
    ).evaluate(_rag_result())
    assert res_err.overall_status == "error"
    assert res_err.is_satisfactory is False
    assert res_err.should_abstain is True
    assert res_err.needs_retry is False
    assert res_err.uncertainty is True
    assert res_err.used_llm is True
    assert "super-secret-api-key" not in (res_err.evaluation_error or "")
    assert "[REDACTED]" in (res_err.evaluation_error or "")
    assert sleeps == [0.5]


def test_12_to_evaluation_summary_integrates_with_planner_limits_and_dedup():
    settings = Settings(_env_file=None, GEMINI_API_KEY="secret-key")
    planner = PlannerComponent(max_attempts=2)

    # First retry recommended by Evaluator -> Planner allows REWRITE_AND_RETRY at attempt 1
    retry_client = _FakeGenAIClient(
        lambda **kw: SimpleNamespace(
            text=json.dumps(
                _llm_payload(
                    completeness_score=2,
                    missing_aspects=["Missing variance explanation."],
                    needs_retry=True,
                    suggested_query="PCA explained variance and dimensionality reduction",
                    reason="Answer omitted explained variance; retry with refined query.",
                )
            )
        )
    )
    eval_res: AnswerEvaluatorResult = AnswerEvaluator(settings=settings, client=retry_client).evaluate(_rag_result())
    summary = eval_res.to_evaluation_summary()

    dec1 = planner.plan(
        _qu(),
        evaluation=summary,
        attempt_count=1,
        tried_queries=["How does PCA reduce dimensionality?"],
    )
    assert dec1.action == "REWRITE_AND_RETRY"
    assert dec1.query_to_use == "PCA explained variance and dimensionality reduction"

    # Duplicate suggested_query -> Planner independently enforces ABSTAIN
    dec_dup = planner.plan(
        _qu(),
        evaluation=summary,
        attempt_count=1,
        tried_queries=[
            "How does PCA reduce dimensionality?",
            "  pca   explained variance and dimensionality reduction ",
        ],
    )
    assert dec_dup.action == "ABSTAIN"

    # Retry budget exhausted (attempt_count == max_attempts) -> Planner independently enforces ABSTAIN
    dec_exhausted = planner.plan(
        _qu(),
        evaluation=summary,
        attempt_count=2,
        tried_queries=["How does PCA reduce dimensionality?"],
    )
    assert dec_exhausted.action == "ABSTAIN"


def test_13_non_fallback_factual_answer_without_citation_fails_citation_validation():
    fake_client = _FakeGenAIClient(
        lambda **kw: SimpleNamespace(
            text=json.dumps(
                _llm_payload(
                    contains_factual_claims=True,
                    citations_support_claims=True,
                    should_abstain=True,
                )
            )
        )
    )
    settings = Settings(_env_file=None, GEMINI_API_KEY="secret-key")
    evaluator = AnswerEvaluator(settings=settings, client=fake_client)

    res = evaluator.evaluate(
        _rag_result(
            answer="PCA reduces dimensionality by projecting data onto orthogonal principal components.",
            used_fallback=False,
        )
    )

    assert res.contains_factual_claims is True
    assert res.mismatched_citation_refs == []
    assert res.citation_support_valid is False
    assert res.is_satisfactory is False


def test_14_non_fallback_answer_without_factual_claims_and_without_citations_passes_citation_validation():
    fake_client = _FakeGenAIClient(
        lambda **kw: SimpleNamespace(
            text=json.dumps(
                _llm_payload(
                    contains_factual_claims=False,
                    citations_support_claims=True,
                )
            )
        )
    )
    settings = Settings(_env_file=None, GEMINI_API_KEY="secret-key")
    evaluator = AnswerEvaluator(settings=settings, client=fake_client)

    res = evaluator.evaluate(
        _rag_result(
            answer="Sure, please specify which aspect you would like to focus on.",
            used_fallback=False,
        )
    )

    assert res.contains_factual_claims is False
    assert res.mismatched_citation_refs == []
    assert res.citation_support_valid is True


def test_15_non_fallback_answer_without_factual_claims_with_valid_citations_passes():
    fake_client = _FakeGenAIClient(
        lambda **kw: SimpleNamespace(
            text=json.dumps(
                _llm_payload(
                    contains_factual_claims=False,
                    citations_support_claims=True,
                )
            )
        )
    )
    settings = Settings(_env_file=None, GEMINI_API_KEY="secret-key")
    evaluator = AnswerEvaluator(settings=settings, client=fake_client)

    res = evaluator.evaluate(
        _rag_result(
            answer="Please refer to the relevant section [Lecture_04.pdf, Page 3].",
            used_fallback=False,
        )
    )

    assert res.contains_factual_claims is False
    assert res.mismatched_citation_refs == []
    assert res.citation_support_valid is True


def test_16_mismatched_citation_fails_even_when_no_factual_claims():
    fake_client = _FakeGenAIClient(
        lambda **kw: SimpleNamespace(
            text=json.dumps(
                _llm_payload(
                    contains_factual_claims=False,
                    citations_support_claims=True,
                )
            )
        )
    )
    settings = Settings(_env_file=None, GEMINI_API_KEY="secret-key")
    evaluator = AnswerEvaluator(settings=settings, client=fake_client)

    res = evaluator.evaluate(
        _rag_result(
            answer="Please refer to [NonExistent.pdf, Page 99].",
            used_fallback=False,
        )
    )

    assert res.contains_factual_claims is False
    assert res.mismatched_citation_refs == ["[NonExistent.pdf, Page 99]"]
    assert res.citation_support_valid is False
    assert res.is_satisfactory is False


def test_17_missing_or_malformed_contains_factual_claims_fails_safely():
    settings = Settings(_env_file=None, GEMINI_API_KEY="secret-key")

    missing_payload = _llm_payload()
    del missing_payload["contains_factual_claims"]
    missing_client = _FakeGenAIClient(
        lambda **kw: SimpleNamespace(text=json.dumps(missing_payload))
    )
    res_missing = AnswerEvaluator(settings=settings, client=missing_client).evaluate(_rag_result())
    assert res_missing.overall_status == "error"
    assert res_missing.is_satisfactory is False
    assert res_missing.should_abstain is True
    assert res_missing.uncertainty is True

    malformed_client = _FakeGenAIClient(
        lambda **kw: SimpleNamespace(
            text=json.dumps(_llm_payload(contains_factual_claims="yes"))
        )
    )
    res_malformed = AnswerEvaluator(settings=settings, client=malformed_client).evaluate(_rag_result())
    assert res_malformed.overall_status == "error"
    assert res_malformed.is_satisfactory is False
    assert res_malformed.should_abstain is True
    assert res_malformed.uncertainty is True


def test_18_non_fallback_incomplete_answer_with_targeted_query_triggers_retry():
    fake_client = _FakeGenAIClient(
        lambda **kw: SimpleNamespace(
            text=json.dumps(
                _llm_payload(
                    completeness_score=2,
                    missing_aspects=["Missing orthogonal projection explanation."],
                    retrieval_sufficiency="partial",
                    needs_retry=True,
                    should_abstain=False,
                    suggested_query="PCA orthogonal principal component projection variance",
                    reason="Answer omitted orthogonal projection; targeted retry may retrieve missing detail.",
                )
            )
        )
    )
    settings = Settings(_env_file=None, GEMINI_API_KEY="secret-key")
    evaluator = AnswerEvaluator(settings=settings, client=fake_client)

    res = evaluator.evaluate(_rag_result(used_fallback=False))

    assert res.overall_status == "retry"
    assert res.is_satisfactory is False
    assert res.needs_retry is True
    assert res.should_abstain is False
    assert res.suggested_query == "PCA orthogonal principal component projection variance"
    assert "completeness_score <= 2" in fake_client.models.calls[0]["config"].system_instruction


def test_19_non_fallback_insufficient_retrieval_with_targeted_query_triggers_retry():
    fake_client = _FakeGenAIClient(
        lambda **kw: SimpleNamespace(
            text=json.dumps(
                _llm_payload(
                    evidence_relevance_score=2,
                    evidence_relevant=False,
                    retrieval_sufficiency="insufficient",
                    completeness_score=2,
                    missing_aspects=["Missing dimensionality reduction steps."],
                    needs_retry=True,
                    should_abstain=False,
                    suggested_query="Principal Component Analysis dimensionality reduction steps",
                    reason="Retrieved chunks only mention PCA briefly; targeted query may improve evidence.",
                )
            )
        )
    )
    settings = Settings(_env_file=None, GEMINI_API_KEY="secret-key")
    evaluator = AnswerEvaluator(settings=settings, client=fake_client)

    res = evaluator.evaluate(_rag_result(used_fallback=False))

    assert res.overall_status == "retry"
    assert res.is_satisfactory is False
    assert res.needs_retry is True
    assert res.should_abstain is False
    assert res.suggested_query == "Principal Component Analysis dimensionality reduction steps"


def test_20_non_fallback_missing_aspects_without_useful_retry_query_abstains():
    fake_client = _FakeGenAIClient(
        lambda **kw: SimpleNamespace(
            text=json.dumps(
                _llm_payload(
                    completeness_score=2,
                    missing_aspects=["Requires external benchmark numbers not in lecture."],
                    retrieval_sufficiency="insufficient",
                    needs_retry=False,
                    should_abstain=True,
                    suggested_query=None,
                    reason="Missing details are unlikely to exist in the knowledge base; abstaining.",
                )
            )
        )
    )
    settings = Settings(_env_file=None, GEMINI_API_KEY="secret-key")
    evaluator = AnswerEvaluator(settings=settings, client=fake_client)

    res = evaluator.evaluate(_rag_result(used_fallback=False))

    assert res.overall_status == "abstain"
    assert res.is_satisfactory is False
    assert res.needs_retry is False
    assert res.should_abstain is True
    assert res.suggested_query is None


def test_21_multi_turn_resolved_executed_query_accepted_without_false_drift():
    fake_client = _FakeGenAIClient(
        lambda **kw: SimpleNamespace(
            text=json.dumps(
                _llm_payload(
                    rewrite_drift_detected=False,
                    answer_relevance_score=5,
                    answer_relevant=True,
                    completeness_score=5,
                    reason="Answer is grounded in retrieved chunks and completely addresses the resolved executed_query.",
                )
            )
        )
    )
    settings = Settings(_env_file=None, GEMINI_API_KEY="secret-key")
    evaluator = AnswerEvaluator(settings=settings, client=fake_client)

    res = evaluator.evaluate(
        _rag_result(
            original_question="Can you explain the second one?",
            executed_query="Explain Unsupervised Learning in Machine Learning.",
            answer="Unsupervised learning discovers hidden patterns in unlabeled data [lecture_2.pdf, Page 4].",
            chunks=[
                ToolEvidenceChunk(
                    document_id="doc-ml",
                    ingestion_run_id="run-ml",
                    filename="lecture_2.pdf",
                    page_number=4,
                    chunk_index=0,
                    text="Unsupervised learning discovers hidden patterns in unlabeled data.",
                    score=0.91,
                )
            ],
        )
    )

    assert res.overall_status == "satisfactory"
    assert res.is_satisfactory is True
    assert res.rewrite_drift_detected is False
    sys_inst = fake_client.models.calls[0]["config"].system_instruction
    assert "Use executed_query as the primary reference for answer relevance and completeness." in sys_inst
    assert "context-dependent follow-up" in sys_inst


def test_22_resolved_executed_query_still_enforces_pdf_grounding_and_citation_validation():
    # Unsupported claim absent from retrieved chunks is still rejected
    unsupported_client = _FakeGenAIClient(
        lambda **kw: SimpleNamespace(
            text=json.dumps(
                _llm_payload(
                    groundedness_score=2,
                    unsupported_claims=["Unsupervised learning always requires labeled targets."],
                    needs_retry=False,
                    should_abstain=True,
                    reason="Claim contradicts/is absent from retrieved PDF chunks.",
                )
            )
        )
    )
    settings = Settings(_env_file=None, GEMINI_API_KEY="secret-key")
    evaluator_ungrounded = AnswerEvaluator(settings=settings, client=unsupported_client)

    res_ungrounded = evaluator_ungrounded.evaluate(
        _rag_result(
            original_question="Can you explain the second one?",
            executed_query="Explain Unsupervised Learning in Machine Learning.",
            answer="Unsupervised learning always requires labeled targets [lecture_2.pdf, Page 4].",
            chunks=[
                ToolEvidenceChunk(
                    document_id="doc-ml",
                    ingestion_run_id="run-ml",
                    filename="lecture_2.pdf",
                    page_number=4,
                    chunk_index=0,
                    text="Unsupervised learning discovers hidden patterns in unlabeled data.",
                    score=0.91,
                )
            ],
        )
    )
    assert res_ungrounded.is_satisfactory is False
    assert res_ungrounded.overall_status == "abstain"

    # Invented filename/page citation is still caught deterministically
    citation_client = _FakeGenAIClient(
        lambda **kw: SimpleNamespace(text=json.dumps(_llm_payload()))
    )
    evaluator_citation = AnswerEvaluator(settings=settings, client=citation_client)
    res_bad_cite = evaluator_citation.evaluate(
        _rag_result(
            original_question="Can you explain the second one?",
            executed_query="Explain Unsupervised Learning in Machine Learning.",
            answer="Unsupervised learning finds hidden patterns [invented_book.pdf, Page 99].",
            chunks=[
                ToolEvidenceChunk(
                    document_id="doc-ml",
                    ingestion_run_id="run-ml",
                    filename="lecture_2.pdf",
                    page_number=4,
                    chunk_index=0,
                    text="Unsupervised learning discovers hidden patterns in unlabeled data.",
                    score=0.91,
                )
            ],
        )
    )
    assert res_bad_cite.is_satisfactory is False
    assert res_bad_cite.citation_support_valid is False
    assert "[invented_book.pdf, Page 99]" in res_bad_cite.mismatched_citation_refs


