from unittest.mock import MagicMock, patch
import uuid

import pytest

from app.core.config import Settings
from app.repositories.document_repository import DocumentRepository
from app.services.embedding_service import EmbeddingServiceError
from app.services.llm_service import FALLBACK_ANSWER, LLMGenerationResult, LLMServiceError
from app.services.qdrant_service import QdrantServiceError, RetrievedChunk
from app.services.rag_query_service import (
    EMPTY_KB_FALLBACK,
    RAGQueryError,
    RAGQueryService,
    build_context,
)


def _make_hit(
    *,
    doc_id: str | None = None,
    run_id: str | None = None,
    filename: str = "lecture_3.pdf",
    page_number: int = 19,
    chunk_index: int = 0,
    score: float = 0.90,
    text: str = "XCON saved $25 million for DEC.",
) -> RetrievedChunk:
    return RetrievedChunk(
        document_id=doc_id or str(uuid.uuid4()),
        ingestion_run_id=run_id or str(uuid.uuid4()),
        filename=filename,
        page_number=page_number,
        chunk_index=chunk_index,
        total_pages=32,
        text=text,
        score=score,
    )


def test_rag_query_success_order_context_and_citations():
    doc_id = uuid.uuid4()
    run_id = uuid.uuid4()
    events: list[str] = []

    hit1 = _make_hit(
        doc_id=str(doc_id),
        run_id=str(run_id),
        filename="lecture_3.pdf",
        page_number=19,
        chunk_index=0,
        score=0.92,
        text="XCON saved $25 million for DEC.",
    )
    hit2 = _make_hit(
        doc_id=str(doc_id),
        run_id=str(run_id),
        filename="lecture_3.pdf",
        page_number=19,
        chunk_index=1,
        score=0.81,
        text="XCON automated computer configuration.",
    )

    mock_embedder = MagicMock()
    mock_embedder.embed_query.side_effect = lambda q: (
        events.append("embed_query") or [1.0] + [0.0] * 767
    )
    mock_qdrant = MagicMock()
    mock_qdrant.search_similar_chunks.side_effect = lambda *a, **kw: (
        events.append("qdrant_search") or [hit1, hit2]
    )
    mock_llm = MagicMock()
    mock_llm.generate_answer.side_effect = lambda **kw: (
        events.append("llm_generate")
        or LLMGenerationResult(
            answer="XCON saved $25 million for DEC [lecture_3.pdf, Page 19].",
            model="gemini-3.5-flash-lite",
            temperature=0.0,
            used_fallback=False,
        )
    )

    service = RAGQueryService(
        settings=Settings(_env_file=None),
        embedding_service=mock_embedder,
        qdrant_service=mock_qdrant,
        llm_service=mock_llm,
    )

    with patch.object(
        DocumentRepository,
        "list_active_ingestion_runs",
        side_effect=lambda db: events.append("list_active_runs") or {doc_id: run_id},
    ):
        result = service.answer_question(MagicMock(), "What did XCON save?")

    assert events == ["list_active_runs", "embed_query", "qdrant_search", "llm_generate"]
    assert result.answer == "XCON saved $25 million for DEC [lecture_3.pdf, Page 19]."
    assert result.used_fallback is False
    assert result.retrieved_chunks_count == 2
    # Deduplicated to 1 citation for (doc_id, page 19) with highest score 0.92
    assert len(result.citations) == 1
    assert result.citations[0].document_id == str(doc_id)
    assert result.citations[0].filename == "lecture_3.pdf"
    assert result.citations[0].page_number == 19
    assert result.citations[0].score == 0.92

    passed_context = mock_llm.generate_answer.call_args.kwargs["context"]
    assert passed_context == build_context([hit1, hit2])


def test_rag_query_empty_kb_makes_zero_external_calls():
    mock_embedder = MagicMock()
    mock_qdrant = MagicMock()
    mock_llm = MagicMock()
    service = RAGQueryService(
        settings=Settings(_env_file=None),
        embedding_service=mock_embedder,
        qdrant_service=mock_qdrant,
        llm_service=mock_llm,
    )

    with patch.object(DocumentRepository, "list_active_ingestion_runs", return_value={}):
        result = service.answer_question(MagicMock(), "Any question?")

    assert result.used_fallback is True
    assert result.answer == EMPTY_KB_FALLBACK
    assert result.citations == []
    assert result.retrieved_chunks_count == 0
    mock_embedder.embed_query.assert_not_called()
    mock_qdrant.search_similar_chunks.assert_not_called()
    mock_llm.generate_answer.assert_not_called()


def test_rag_query_empty_retrieval_skips_llm_call():
    mock_embedder = MagicMock()
    mock_embedder.embed_query.return_value = [1.0] + [0.0] * 767
    mock_qdrant = MagicMock()
    mock_qdrant.search_similar_chunks.return_value = []
    mock_llm = MagicMock()

    service = RAGQueryService(
        settings=Settings(_env_file=None),
        embedding_service=mock_embedder,
        qdrant_service=mock_qdrant,
        llm_service=mock_llm,
    )

    with patch.object(
        DocumentRepository,
        "list_active_ingestion_runs",
        return_value={uuid.uuid4(): uuid.uuid4()},
    ):
        result = service.answer_question(MagicMock(), "Out of scope question?")

    assert result.used_fallback is True
    assert result.answer == FALLBACK_ANSWER
    assert result.citations == []
    mock_llm.generate_answer.assert_not_called()


def test_rag_query_strips_hallucinated_citations_and_handles_llm_fallback():
    doc_id = str(uuid.uuid4())
    hit = _make_hit(doc_id=doc_id, filename="lecture_3.pdf", page_number=19)

    mock_embedder = MagicMock()
    mock_embedder.embed_query.return_value = [1.0] + [0.0] * 767
    mock_qdrant = MagicMock()
    mock_qdrant.search_similar_chunks.return_value = [hit]
    mock_llm = MagicMock()
    mock_llm.generate_answer.return_value = LLMGenerationResult(
        answer="XCON saved $25M [lecture_3.pdf, Page 19] [invented.pdf, Page 99].",
        model="gemini-3.5-flash-lite",
        temperature=0.0,
        used_fallback=False,
    )

    service = RAGQueryService(
        settings=Settings(_env_file=None),
        embedding_service=mock_embedder,
        qdrant_service=mock_qdrant,
        llm_service=mock_llm,
    )
    with patch.object(
        DocumentRepository,
        "list_active_ingestion_runs",
        return_value={uuid.UUID(doc_id): uuid.uuid4()},
    ):
        res = service.answer_question(MagicMock(), "What did XCON save?")

    assert "[invented.pdf, Page 99]" not in res.answer
    assert "[lecture_3.pdf, Page 19]" in res.answer
    assert len(res.citations) == 1
    assert res.citations[0].filename == "lecture_3.pdf"

    # When LLM returns fallback, citations must be empty
    mock_llm.generate_answer.return_value = LLMGenerationResult(
        answer=FALLBACK_ANSWER,
        model="gemini-3.5-flash-lite",
        temperature=0.0,
        used_fallback=True,
    )
    with patch.object(
        DocumentRepository,
        "list_active_ingestion_runs",
        return_value={uuid.UUID(doc_id): uuid.uuid4()},
    ):
        res_fb = service.answer_question(MagicMock(), "Unknown?")
    assert res_fb.used_fallback is True
    assert res_fb.citations == []
    assert res_fb.retrieved_chunks == [hit]


def test_rag_query_validation_and_service_error_propagation():
    service = RAGQueryService(
        settings=Settings(_env_file=None),
        embedding_service=MagicMock(),
        qdrant_service=MagicMock(),
        llm_service=MagicMock(),
    )
    with pytest.raises(RAGQueryError):
        service.answer_question(MagicMock(), "   ")

    with patch.object(
        DocumentRepository,
        "list_active_ingestion_runs",
        return_value={uuid.uuid4(): uuid.uuid4()},
    ):
        service._embedder.embed_query.side_effect = EmbeddingServiceError("Embed failed")
        with pytest.raises(EmbeddingServiceError):
            service.answer_question(MagicMock(), "Q?")

        service._embedder.embed_query.side_effect = None
        service._embedder.embed_query.return_value = [1.0] + [0.0] * 767
        service._qdrant.search_similar_chunks.side_effect = QdrantServiceError("Qdrant down")
        with pytest.raises(QdrantServiceError):
            service.answer_question(MagicMock(), "Q?")

        service._qdrant.search_similar_chunks.side_effect = None
        service._qdrant.search_similar_chunks.return_value = [_make_hit()]
        service._llm.generate_answer.side_effect = LLMServiceError("LLM quota")
        with pytest.raises(LLMServiceError):
            service.answer_question(MagicMock(), "Q?")


def test_rag_query_preserves_exact_retrieved_chunks_and_empty_fallbacks():
    doc_id = str(uuid.uuid4())
    long_text = "A" * 350
    hit1 = _make_hit(doc_id=doc_id, filename="lecture_3.pdf", page_number=19, chunk_index=0, score=0.92, text=long_text)
    hit2 = _make_hit(doc_id=doc_id, filename="lecture_3.pdf", page_number=19, chunk_index=1, score=0.81, text="Second chunk on same page.")

    mock_embedder = MagicMock()
    mock_embedder.embed_query.return_value = [1.0] + [0.0] * 767
    mock_qdrant = MagicMock()
    mock_qdrant.search_similar_chunks.return_value = [hit1, hit2]
    mock_llm = MagicMock()
    mock_llm.generate_answer.return_value = LLMGenerationResult(
        answer="Grounded [lecture_3.pdf, Page 19].",
        model="gemini-3.5-flash-lite",
        temperature=0.0,
        used_fallback=False,
    )

    service = RAGQueryService(
        settings=Settings(_env_file=None),
        embedding_service=mock_embedder,
        qdrant_service=mock_qdrant,
        llm_service=mock_llm,
    )
    with patch.object(DocumentRepository, "list_active_ingestion_runs", return_value={uuid.UUID(doc_id): uuid.uuid4()}):
        res = service.answer_question(MagicMock(), "Q?")

    assert res.retrieved_chunks == [hit1, hit2]
    assert res.retrieved_chunks[0].text == long_text
    assert len(res.citations) == 1  # deduplicated by (doc_id, page_number), while both chunks preserved

    # Empty retrieval fallback -> empty retrieved_chunks
    mock_qdrant.search_similar_chunks.return_value = []
    with patch.object(DocumentRepository, "list_active_ingestion_runs", return_value={uuid.UUID(doc_id): uuid.uuid4()}):
        res_empty = service.answer_question(MagicMock(), "Q?")
    assert res_empty.used_fallback is True
    assert res_empty.retrieved_chunks == []

    # Empty KB fallback -> empty retrieved_chunks
    with patch.object(DocumentRepository, "list_active_ingestion_runs", return_value={}):
        res_nokb = service.answer_question(MagicMock(), "Q?")
    assert res_nokb.used_fallback is True
    assert res_nokb.retrieved_chunks == []


def test_rag_query_forwards_context_to_llm_only_embeds_standalone_query_and_preserves_legacy_mocks():
    from app.schemas.memory import ConversationContext, ConversationTurnContext

    doc_id = str(uuid.uuid4())
    hit = _make_hit(doc_id=doc_id, filename="ml.pdf", page_number=4, text="Supervised and Unsupervised.")

    class _LegacyLLM:
        def __init__(self):
            self.calls = []

        def generate_answer(self, *, question: str, context: str):
            self.calls.append((question, context))
            return LLMGenerationResult(
                answer="Grounded [ml.pdf, Page 4].",
                model="gemini-3.5-flash-lite",
                temperature=0.0,
                used_fallback=False,
            )

    mock_embedder = MagicMock()
    mock_embedder.embed_query.return_value = [1.0] + [0.0] * 767
    mock_qdrant = MagicMock()
    mock_qdrant.search_similar_chunks.return_value = [hit]
    legacy_llm = _LegacyLLM()

    legacy_service = RAGQueryService(
        settings=Settings(_env_file=None),
        embedding_service=mock_embedder,
        qdrant_service=mock_qdrant,
        llm_service=legacy_llm,
    )
    with patch.object(DocumentRepository, "list_active_ingestion_runs", return_value={uuid.UUID(doc_id): uuid.uuid4()}):
        res_legacy = legacy_service.answer_question(
            MagicMock(),
            "What is Machine Learning?",
            conversation_context=ConversationContext(),
        )
    assert res_legacy.answer == "Grounded [ml.pdf, Page 4]."
    assert len(legacy_llm.calls) == 1

    mock_llm = MagicMock()
    mock_llm.generate_answer.return_value = LLMGenerationResult(
        answer="Types include Supervised [ml.pdf, Page 4] [fake.pdf, Page 9].",
        model="gemini-3.5-flash-lite",
        temperature=0.0,
        used_fallback=False,
    )
    ctx = ConversationContext(
        summary_text="Discussed ML basics.",
        recent_turns=[
            ConversationTurnContext(
                user_content="What is ML?",
                assistant_content="ML is a subfield of AI.",
            )
        ],
    )
    ctx_service = RAGQueryService(
        settings=Settings(_env_file=None),
        embedding_service=mock_embedder,
        qdrant_service=mock_qdrant,
        llm_service=mock_llm,
    )
    with patch.object(DocumentRepository, "list_active_ingestion_runs", return_value={uuid.UUID(doc_id): uuid.uuid4()}):
        res_ctx = ctx_service.answer_question(
            MagicMock(),
            "What are the types of Machine Learning?",
            conversation_context=ctx,
        )

    # Embedding uses ONLY standalone query, never conversation history
    assert mock_embedder.embed_query.call_args_list[-1].args == (
        "What are the types of Machine Learning?",
    )
    assert "[fake.pdf, Page 9]" not in res_ctx.answer
    assert len(res_ctx.citations) == 1
    mock_llm.generate_answer.assert_called_once()
    assert mock_llm.generate_answer.call_args.kwargs["conversation_context"] == ctx

    # Empty retrieval with context still short-circuits to FALLBACK_ANSWER without calling LLM
    mock_qdrant.search_similar_chunks.return_value = []
    mock_llm.generate_answer.reset_mock()
    with patch.object(DocumentRepository, "list_active_ingestion_runs", return_value={uuid.UUID(doc_id): uuid.uuid4()}):
        res_empty = ctx_service.answer_question(
            MagicMock(),
            "Unknown topic",
            conversation_context=ctx,
        )
    assert res_empty.used_fallback is True
    assert res_empty.answer == FALLBACK_ANSWER
    mock_llm.generate_answer.assert_not_called()
