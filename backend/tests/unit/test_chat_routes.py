from unittest.mock import MagicMock, patch
import uuid

from fastapi.testclient import TestClient

from app.api.routes.chat import get_rag_query_service
from app.core.config import Settings
from app.database.session import get_db
from app.main import app
from app.services.embedding_service import EmbeddingServiceError
from app.services.llm_service import FALLBACK_ANSWER, LLMServiceError
from app.services.qdrant_service import QdrantServiceError
from app.services.rag_query_service import (
    CitationItem,
    EMPTY_KB_FALLBACK,
    RAGQueryResult,
)


def _make_chat_client(mock_rag: MagicMock):
    mock_db = MagicMock()

    def override_get_db():
        yield mock_db

    app.dependency_overrides[get_db] = override_get_db
    app.dependency_overrides[get_rag_query_service] = lambda: mock_rag
    return TestClient(app), mock_db


def test_chat_query_success_and_citation_serialization():
    doc_id = str(uuid.uuid4())
    mock_rag = MagicMock()
    mock_rag.answer_question.return_value = RAGQueryResult(
        question="What did XCON save?",
        answer="XCON saved $25 million for DEC [lecture_3.pdf, Page 19].",
        citations=[
            CitationItem(
                document_id=doc_id,
                filename="lecture_3.pdf",
                page_number=19,
                chunk_index=2,
                score=0.9123,
                snippet="XCON saved $25 million for DEC.",
            )
        ],
        used_fallback=False,
        retrieved_chunks_count=1,
    )
    client, mock_db = _make_chat_client(mock_rag)
    try:
        resp = client.post("/api/chat/query", json={"question": "  What did XCON save?  "})
        assert resp.status_code == 200
        body = resp.json()
        assert body["question"] == "What did XCON save?"
        assert body["answer"] == "XCON saved $25 million for DEC [lecture_3.pdf, Page 19]."
        assert body["used_fallback"] is False
        assert body["retrieved_chunks_count"] == 1
        assert body["citations"] == [
            {
                "document_id": doc_id,
                "filename": "lecture_3.pdf",
                "page_number": 19,
                "chunk_index": 2,
                "score": 0.9123,
                "snippet": "XCON saved $25 million for DEC.",
            }
        ]
        mock_rag.answer_question.assert_called_once_with(mock_db, "What did XCON save?")
    finally:
        app.dependency_overrides.clear()


def test_chat_query_validation_rejects_empty_whitespace_and_too_long():
    client, _ = _make_chat_client(MagicMock())
    try:
        assert client.post("/api/chat/query", json={"question": ""}).status_code == 422
        assert client.post("/api/chat/query", json={"question": "   \t\n  "}).status_code == 422
        assert client.post("/api/chat/query", json={"question": "a" * 2001}).status_code == 422
        assert client.post("/api/chat/query", json={}).status_code == 422
    finally:
        app.dependency_overrides.clear()


def test_chat_query_empty_kb_and_empty_retrieval_fallbacks():
    mock_rag = MagicMock()
    client, _ = _make_chat_client(mock_rag)
    try:
        mock_rag.answer_question.return_value = RAGQueryResult(
            question="Q1?",
            answer=EMPTY_KB_FALLBACK,
            citations=[],
            used_fallback=True,
            retrieved_chunks_count=0,
        )
        r1 = client.post("/api/chat/query", json={"question": "Q1?"})
        assert r1.status_code == 200
        assert r1.json()["used_fallback"] is True
        assert r1.json()["citations"] == []

        mock_rag.answer_question.return_value = RAGQueryResult(
            question="Q2?",
            answer=FALLBACK_ANSWER,
            citations=[],
            used_fallback=True,
            retrieved_chunks_count=0,
        )
        r2 = client.post("/api/chat/query", json={"question": "Q2?"})
        assert r2.status_code == 200
        assert r2.json()["answer"] == FALLBACK_ANSWER
        assert r2.json()["used_fallback"] is True
    finally:
        app.dependency_overrides.clear()


def test_chat_query_maps_service_errors_and_sanitizes_secrets():
    mock_rag = MagicMock()
    client, _ = _make_chat_client(mock_rag)
    secret = "AIzaSuperSecretChatKey"
    try:
        with patch(
            "app.api.routes.chat.get_settings",
            return_value=Settings(_env_file=None, GEMINI_API_KEY=secret),
        ):
            # Qdrant unavailable -> 503
            mock_rag.answer_question.side_effect = QdrantServiceError("Connection refused")
            r_qd = client.post("/api/chat/query", json={"question": "Q?"})
            assert r_qd.status_code == 503

            # Missing API key / config -> 503
            mock_rag.answer_question.side_effect = EmbeddingServiceError("GEMINI_API_KEY is not configured.")
            r_cfg = client.post("/api/chat/query", json={"question": "Q?"})
            assert r_cfg.status_code == 503

            # Upstream Gemini error -> 502 with secret redacted
            mock_rag.answer_question.side_effect = LLMServiceError(f"429 failed for {secret}")
            r_llm = client.post("/api/chat/query", json={"question": "Q?"})
            assert r_llm.status_code == 502
            assert secret not in r_llm.text
            assert "[REDACTED]" in r_llm.text

            # Unexpected error -> 500 with generic safe detail
            mock_rag.answer_question.side_effect = RuntimeError(f"Internal trace {secret}")
            r_500 = client.post("/api/chat/query", json={"question": "Q?"})
            assert r_500.status_code == 500
            assert secret not in r_500.text
            assert "Internal trace" not in r_500.text
    finally:
        app.dependency_overrides.clear()
