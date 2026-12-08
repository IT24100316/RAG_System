from unittest.mock import MagicMock

import pytest

from app.core.config import Settings
from app.services.embedding_service import EmbeddingServiceError
from app.services.llm_service import FALLBACK_ANSWER, LLMServiceError
from app.services.qdrant_service import QdrantServiceError, RetrievedChunk
from app.services.rag_query_service import CitationItem, RAGQueryError, RAGQueryResult
from app.tools import FullRAGTool, ToolEvidenceChunk


def _make_settings() -> Settings:
    return Settings(
        _env_file=None,
        GEMINI_API_KEY="secret-gemini-key",
        SUPABASE_SERVICE_ROLE_KEY="secret-supa-key",
        QDRANT_API_KEY="secret-qdrant-key",
    )


def test_full_rag_tool_success_and_query_preservation():
    mock_db = MagicMock()
    mock_rag = MagicMock()
    full_text_1 = "Principal Component Analysis (PCA) reduces dimensionality. " + ("X" * 260)
    full_text_2 = "Second chunk on same page 10 preserved even when citations are deduplicated."
    chunk_1 = RetrievedChunk(
        document_id="doc-1",
        ingestion_run_id="run-1",
        filename="lecture_4.pdf",
        page_number=10,
        chunk_index=2,
        total_pages=25,
        text=full_text_1,
        score=0.81234,
    )
    chunk_2 = RetrievedChunk(
        document_id="doc-1",
        ingestion_run_id="run-1",
        filename="lecture_4.pdf",
        page_number=10,
        chunk_index=3,
        total_pages=25,
        text=full_text_2,
        score=0.7511,
    )
    mock_rag.answer_question.return_value = RAGQueryResult(
        question="What is PCA?",
        answer="PCA reduces dimensionality [lecture_4.pdf, Page 10].",
        citations=[
            CitationItem(
                document_id="doc-1",
                filename="lecture_4.pdf",
                page_number=10,
                chunk_index=2,
                score=0.8123,
                snippet="Principal Component Analysis (PCA) reduces dimensionality.",
            ),
            CitationItem(
                document_id="doc-1",
                filename="lecture_4.pdf",
                page_number=11,
                chunk_index=4,
                score=0.7012,
                snippet="PCA projects data onto orthogonal principal components.",
            ),
        ],
        used_fallback=False,
        retrieved_chunks_count=2,
        model="gemini-3.5-flash-lite",
        temperature=0.0,
        retrieved_chunks=[chunk_1, chunk_2],
    )

    tool = FullRAGTool(rag_service=mock_rag, settings=_make_settings())
    res = tool.run(mock_db, "What is PCA?", original_question="pca what?")

    mock_rag.answer_question.assert_called_once_with(mock_db, "What is PCA?")
    mock_db.commit.assert_not_called()
    mock_db.rollback.assert_not_called()
    mock_db.close.assert_not_called()

    assert res.success is True
    assert res.used_fallback is False
    assert res.original_question == "pca what?"
    assert res.executed_query == "What is PCA?"
    assert res.answer == "PCA reduces dimensionality [lecture_4.pdf, Page 10]."
    assert res.citation_count == 2
    assert res.similarity_scores == [0.8123, 0.7012]
    assert res.top_score == 0.8123
    assert res.retrieved_chunks_count == 2
    assert res.model == "gemini-3.5-flash-lite"
    assert res.temperature == 0.0
    assert res.error_type is None
    assert res.latency_ms >= 0.0

    assert len(res.retrieved_chunks) == 2
    assert isinstance(res.retrieved_chunks[0], ToolEvidenceChunk)
    assert res.retrieved_chunks[0].document_id == "doc-1"
    assert res.retrieved_chunks[0].ingestion_run_id == "run-1"
    assert res.retrieved_chunks[0].filename == "lecture_4.pdf"
    assert res.retrieved_chunks[0].page_number == 10
    assert res.retrieved_chunks[0].chunk_index == 2
    assert res.retrieved_chunks[0].total_pages == 25
    assert res.retrieved_chunks[0].text == full_text_1
    assert res.retrieved_chunks[0].score == 0.81234
    assert res.retrieved_chunks[1].text == full_text_2


def test_full_rag_tool_successful_fallback_keeps_success_true_and_used_fallback_true():
    mock_db = MagicMock()
    mock_rag = MagicMock()
    mock_rag.answer_question.return_value = RAGQueryResult(
        question="What is quantum gravity?",
        answer=FALLBACK_ANSWER,
        citations=[],
        used_fallback=True,
        retrieved_chunks_count=0,
    )

    tool = FullRAGTool(rag_service=mock_rag, settings=_make_settings())
    res = tool.run(mock_db, "What is quantum gravity?")

    assert res.success is True
    assert res.used_fallback is True
    assert res.answer == FALLBACK_ANSWER
    assert res.citation_count == 0
    assert res.similarity_scores == []
    assert res.top_score is None
    assert res.retrieved_chunks == []


def test_full_rag_tool_invalid_and_whitespace_queries_skip_rag_service():
    mock_db = MagicMock()
    mock_rag = MagicMock()
    tool = FullRAGTool(rag_service=mock_rag, settings=_make_settings())

    for bad in ("", "   ", None):
        res = tool.run(mock_db, bad)  # type: ignore[arg-type]
        assert res.success is False
        assert res.used_fallback is False
        assert res.error_type == "RAGQueryError"

    mock_rag.answer_question.assert_not_called()


@pytest.mark.parametrize(
    "exc_cls, raw_msg, secret",
    [
        (QdrantServiceError, "Qdrant auth failed with secret-qdrant-key", "secret-qdrant-key"),
        (EmbeddingServiceError, "Embed failed with secret-gemini-key", "secret-gemini-key"),
        (LLMServiceError, "LLM failed with secret-gemini-key", "secret-gemini-key"),
        (RAGQueryError, "Invalid RAG input", None),
        (RuntimeError, "Unexpected failure with secret-supa-key", "secret-supa-key"),
    ],
)
def test_full_rag_tool_service_and_unexpected_errors_fail_safely_and_redact_secrets(
    exc_cls, raw_msg, secret
):
    mock_db = MagicMock()
    mock_rag = MagicMock()
    mock_rag.answer_question.side_effect = exc_cls(raw_msg)

    tool = FullRAGTool(rag_service=mock_rag, settings=_make_settings())
    res = tool.run(mock_db, "What is MYCIN?")

    assert res.success is False
    assert res.used_fallback is False
    assert res.error_type == exc_cls.__name__
    assert res.executed_query == "What is MYCIN?"
    assert res.retrieved_chunks == []
    if secret:
        assert secret not in (res.error_message or "")
        assert "[REDACTED]" in (res.error_message or "")


def test_full_rag_tool_forwards_valid_context_and_preserves_legacy_signature_when_absent():
    from app.schemas.memory import ConversationContext, ConversationTurnContext

    mock_db = MagicMock()

    class _LegacyFakeRagService:
        def __init__(self):
            self.calls = []

        def answer_question(self, db, query: str):
            self.calls.append((db, query))
            return RAGQueryResult(
                question=query,
                answer="Legacy answer.",
                citations=[],
                used_fallback=False,
                retrieved_chunks_count=1,
            )

    legacy_rag = _LegacyFakeRagService()
    tool_legacy = FullRAGTool(rag_service=legacy_rag, settings=_make_settings())
    res_legacy = tool_legacy.run(
        mock_db,
        "What is PCA?",
        original_question="Explain PCA",
        conversation_context=None,
    )
    assert res_legacy.success is True
    assert res_legacy.original_question == "Explain PCA"
    assert res_legacy.executed_query == "What is PCA?"
    assert legacy_rag.calls == [(mock_db, "What is PCA?")]

    # Empty or invalid context also preserves legacy 2-arg signature
    tool_legacy.run(mock_db, "What is PCA?", conversation_context=ConversationContext())
    tool_legacy.run(mock_db, "What is PCA?", conversation_context="invalid-context")
    assert len(legacy_rag.calls) == 3

    mock_rag = MagicMock()
    mock_rag.answer_question.return_value = RAGQueryResult(
        question="What are the types of Machine Learning?",
        answer="Supervised, Unsupervised, and Reinforcement Learning.",
        citations=[],
        used_fallback=False,
        retrieved_chunks_count=1,
    )
    ctx = ConversationContext(
        summary_text="Discussing ML.",
        recent_turns=[
            ConversationTurnContext(
                user_content="What is Machine Learning?",
                assistant_content="ML is a subfield of AI.",
            )
        ],
    )
    tool = FullRAGTool(rag_service=mock_rag, settings=_make_settings())
    res = tool.run(
        mock_db,
        "What are the types of Machine Learning?",
        original_question="What are its types?",
        conversation_context=ctx,
    )

    assert res.success is True
    assert res.original_question == "What are its types?"
    assert res.executed_query == "What are the types of Machine Learning?"
    mock_rag.answer_question.assert_called_once_with(
        mock_db,
        "What are the types of Machine Learning?",
        conversation_context=ctx,
    )
