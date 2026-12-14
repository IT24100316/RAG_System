import logging
from unittest.mock import MagicMock, patch
import uuid

from fastapi.testclient import TestClient

from app.agents.main_agent import MainAgentResult
from app.api.routes.agent import get_main_agent
from app.api.routes.chat import get_rag_query_service
from app.core.config import Settings
from app.core.internal_auth import get_internal_auth_settings
from app.database.session import get_db
from app.main import app
from app.services.embedding_service import EmbeddingServiceError
from app.services.llm_service import FALLBACK_ANSWER, LLMServiceError
from app.services.qdrant_service import QdrantServiceError
from app.services.rag_query_service import CitationItem, RAGQueryResult
from app.tools.full_rag_tool import ToolCitation

_TEST_INTERNAL_KEY = "unit-test-only-internal-ai-key-64-chars-placeholder-value-987654"
_WRONG_INTERNAL_KEY = "wrong-unit-test-internal-ai-key-value-should-never-appear-123456"
_TEST_GEMINI_KEY = "AIzaUnitTestOnlyGeminiKeyNeverExpose"


def _make_settings(internal_api_key: str = _TEST_INTERNAL_KEY) -> Settings:
    return Settings(
        _env_file=None,
        INTERNAL_API_KEY=internal_api_key,
        GEMINI_API_KEY=_TEST_GEMINI_KEY,
    )


def _auth_headers(key: str = _TEST_INTERNAL_KEY) -> dict[str, str]:
    return {"X-Internal-API-Key": key}


def _setup_client(
    *,
    internal_api_key: str = _TEST_INTERNAL_KEY,
    mock_rag: MagicMock | None = None,
    mock_agent: MagicMock | None = None,
):
    mock_db = MagicMock()

    def override_get_db():
        yield mock_db

    rag = mock_rag or MagicMock()
    agent = mock_agent or MagicMock()
    cfg = _make_settings(internal_api_key=internal_api_key)

    app.dependency_overrides[get_db] = override_get_db
    app.dependency_overrides[get_rag_query_service] = lambda: rag
    app.dependency_overrides[get_main_agent] = lambda: agent
    app.dependency_overrides[get_internal_auth_settings] = lambda: cfg

    return TestClient(app), mock_db, rag, agent, cfg


# ---------------------------------------------------------------------------
# Internal API authentication tests across all three endpoints
# ---------------------------------------------------------------------------


def test_internal_ai_endpoints_reject_missing_and_invalid_keys_with_401(caplog):
    client, _, mock_rag, mock_agent, _ = _setup_client()
    try:
        with caplog.at_level(logging.DEBUG):
            cases = [
                ("POST", "/internal/chat/query", {"question": "What is PCA?"}),
                ("POST", "/internal/agent/query", {"question": "What is PCA?"}),
                ("GET", "/internal/health", None),
            ]
            for method, path, body in cases:
                r_missing = client.request(method, path, json=body)
                r_wrong = client.request(
                    method,
                    path,
                    json=body,
                    headers=_auth_headers(_WRONG_INTERNAL_KEY),
                )
                assert r_missing.status_code == 401
                assert r_wrong.status_code == 401
                assert r_missing.json()["detail"] == r_wrong.json()["detail"]
                assert r_missing.json()["status_code"] == 401
                assert _TEST_INTERNAL_KEY not in (r_missing.text + r_wrong.text)
                assert _WRONG_INTERNAL_KEY not in (r_missing.text + r_wrong.text)

        mock_rag.answer_question.assert_not_called()
        mock_agent.run.assert_not_called()
        assert _TEST_INTERNAL_KEY not in caplog.text
        assert _WRONG_INTERNAL_KEY not in caplog.text
    finally:
        app.dependency_overrides.clear()


def test_internal_ai_endpoints_return_503_when_internal_key_unconfigured(caplog):
    client, _, mock_rag, mock_agent, _ = _setup_client(internal_api_key="")
    try:
        with caplog.at_level(logging.DEBUG):
            r_chat = client.post(
                "/internal/chat/query",
                json={"question": "What is PCA?"},
                headers=_auth_headers(_WRONG_INTERNAL_KEY),
            )
            r_agent = client.post(
                "/internal/agent/query",
                json={"question": "What is PCA?"},
                headers=_auth_headers(_WRONG_INTERNAL_KEY),
            )
            r_health = client.get(
                "/internal/health",
                headers=_auth_headers(_WRONG_INTERNAL_KEY),
            )

        for resp in (r_chat, r_agent, r_health):
            assert resp.status_code == 503
            assert resp.json()["status_code"] == 503
            assert "not configured" in resp.json()["detail"].lower()
            assert _WRONG_INTERNAL_KEY not in resp.text

        mock_rag.answer_question.assert_not_called()
        mock_agent.run.assert_not_called()
        assert _WRONG_INTERNAL_KEY not in caplog.text
    finally:
        app.dependency_overrides.clear()


# ---------------------------------------------------------------------------
# Internal chat query tests (POST /internal/chat/query)
# ---------------------------------------------------------------------------


def test_internal_chat_query_success_matches_public_contract_and_calls_rag_service():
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
    client, mock_db, _, _, _ = _setup_client(mock_rag=mock_rag)
    try:
        resp = client.post(
            "/internal/chat/query",
            headers=_auth_headers(),
            json={"question": "  What did XCON save?  "},
        )
        assert resp.status_code == 200
        body = resp.json()
        assert set(body.keys()) == {
            "question",
            "answer",
            "citations",
            "used_fallback",
            "retrieved_chunks_count",
        }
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

        # Validation still returns 422 when authenticated
        assert (
            client.post(
                "/internal/chat/query",
                headers=_auth_headers(),
                json={"question": "   "},
            ).status_code
            == 422
        )
    finally:
        app.dependency_overrides.clear()


def test_internal_chat_query_handles_service_errors_and_redacts_internal_and_gemini_keys(caplog):
    mock_rag = MagicMock()
    client, _, _, _, cfg = _setup_client(mock_rag=mock_rag)
    try:
        with patch("app.api.routes.chat.get_settings", return_value=cfg), caplog.at_level(
            logging.DEBUG
        ):
            mock_rag.answer_question.side_effect = QdrantServiceError(
                f"Qdrant failed with {_TEST_INTERNAL_KEY}"
            )
            r_qd = client.post(
                "/internal/chat/query",
                headers=_auth_headers(),
                json={"question": "Q?"},
            )
            assert r_qd.status_code == 503
            assert _TEST_INTERNAL_KEY not in r_qd.text
            assert "[REDACTED]" in r_qd.text

            mock_rag.answer_question.side_effect = EmbeddingServiceError(
                "GEMINI_API_KEY is not configured."
            )
            r_cfg = client.post(
                "/internal/chat/query",
                headers=_auth_headers(),
                json={"question": "Q?"},
            )
            assert r_cfg.status_code == 503

            mock_rag.answer_question.side_effect = LLMServiceError(
                f"429 failed key={_TEST_GEMINI_KEY} internal={_TEST_INTERNAL_KEY}"
            )
            r_llm = client.post(
                "/internal/chat/query",
                headers=_auth_headers(),
                json={"question": "Q?"},
            )
            assert r_llm.status_code == 502
            assert _TEST_GEMINI_KEY not in r_llm.text
            assert _TEST_INTERNAL_KEY not in r_llm.text
            assert "[REDACTED]" in r_llm.text

            mock_rag.answer_question.side_effect = RuntimeError(
                f"Unexpected trace {_TEST_INTERNAL_KEY}"
            )
            r_500 = client.post(
                "/internal/chat/query",
                headers=_auth_headers(),
                json={"question": "Q?"},
            )
            assert r_500.status_code == 500
            assert _TEST_INTERNAL_KEY not in r_500.text
            assert "Unexpected trace" not in r_500.text

        assert _TEST_INTERNAL_KEY not in caplog.text
        assert _TEST_GEMINI_KEY not in caplog.text
    finally:
        app.dependency_overrides.clear()


# ---------------------------------------------------------------------------
# Internal agent query tests (POST /internal/agent/query)
# ---------------------------------------------------------------------------


def test_internal_agent_query_answered_clarification_and_abstention_preserve_contract():
    doc_id = str(uuid.uuid4())
    mock_agent = MagicMock()
    client, mock_db, _, _, _ = _setup_client(mock_agent=mock_agent)
    try:
        # 1. Answered
        mock_agent.run.return_value = MainAgentResult(
            status="answered",
            original_question="What did XCON save?",
            final_query="What did XCON save for DEC?",
            answer="XCON saved $25 million for DEC [lecture_3.pdf, Page 19].",
            citations=[
                ToolCitation(
                    document_id=doc_id,
                    filename="lecture_3.pdf",
                    page_number=19,
                    chunk_index=2,
                    score=0.9123,
                    snippet="XCON saved $25 million for DEC.",
                )
            ],
            reason="Grounded and complete.",
            used_fallback=False,
            retrieved_chunks_count=1,
            attempts_used=1,
            tried_queries=["What did XCON save for DEC?"],
        )
        r_ans = client.post(
            "/internal/agent/query",
            headers=_auth_headers(),
            json={"question": "  What did XCON save?  "},
        )
        assert r_ans.status_code == 200
        body = r_ans.json()
        assert body["status"] == "answered"
        assert body["original_question"] == "What did XCON save?"
        assert body["final_query"] == "What did XCON save for DEC?"
        assert body["attempts_used"] == 1
        assert body["retrieved_chunks_count"] == 1
        assert body["used_fallback"] is False
        assert len(body["citations"]) == 1
        assert "tried_queries" not in body
        mock_agent.run.assert_called_once_with(mock_db, "What did XCON save?")

        # 2. Clarification
        mock_agent.run.return_value = MainAgentResult(
            status="clarification_needed",
            original_question="explain?",
            clarification_question="Which concept would you like explained?",
            reason="Query requires user clarification.",
        )
        r_clarify = client.post(
            "/internal/agent/query",
            headers=_auth_headers(),
            json={"question": "explain?"},
        )
        assert r_clarify.status_code == 200
        c_body = r_clarify.json()
        assert c_body["status"] == "clarification_needed"
        assert c_body["clarification_question"] == "Which concept would you like explained?"
        assert c_body["citations"] == []

        # 3. Abstention
        mock_agent.run.return_value = MainAgentResult(
            status="abstained",
            original_question="What is the capital of France?",
            final_query="What is the capital of France?",
            answer=FALLBACK_ANSWER,
            reason="No supporting evidence retrieved.",
            used_fallback=True,
            retrieved_chunks_count=0,
            attempts_used=1,
        )
        r_abstain = client.post(
            "/internal/agent/query",
            headers=_auth_headers(),
            json={"question": "What is the capital of France?"},
        )
        assert r_abstain.status_code == 200
        a_body = r_abstain.json()
        assert a_body["status"] == "abstained"
        assert a_body["used_fallback"] is True
        assert a_body["answer"] == FALLBACK_ANSWER

        # Validation still returns 422 when authenticated
        assert (
            client.post(
                "/internal/agent/query",
                headers=_auth_headers(),
                json={"question": ""},
            ).status_code
            == 422
        )
    finally:
        app.dependency_overrides.clear()


def test_internal_agent_query_handles_unexpected_error_and_redacts_secrets(caplog):
    mock_agent = MagicMock()
    mock_agent.run.side_effect = RuntimeError(
        f"Agent crash gemini={_TEST_GEMINI_KEY} internal={_TEST_INTERNAL_KEY}"
    )
    client, _, _, _, cfg = _setup_client(mock_agent=mock_agent)
    try:
        with patch("app.api.routes.agent.get_settings", return_value=cfg), caplog.at_level(
            logging.DEBUG
        ):
            resp = client.post(
                "/internal/agent/query",
                headers=_auth_headers(),
                json={"question": "What is PCA?"},
            )

        assert resp.status_code == 200
        body = resp.json()
        assert body["status"] == "error"
        assert body["used_fallback"] is True
        assert body["answer"] == FALLBACK_ANSWER
        assert _TEST_INTERNAL_KEY not in resp.text
        assert _TEST_GEMINI_KEY not in resp.text
        assert "[REDACTED]" in body["reason"]
        assert _TEST_INTERNAL_KEY not in caplog.text
        assert _TEST_GEMINI_KEY not in caplog.text
    finally:
        app.dependency_overrides.clear()


# ---------------------------------------------------------------------------
# Internal health endpoint tests (GET /internal/health)
# ---------------------------------------------------------------------------


def test_internal_health_returns_public_structure_and_handles_unavailable_dependencies():
    client, _, _, _, _ = _setup_client()
    try:
        with (
            patch(
                "app.services.health_service.check_database_connection",
                return_value={
                    "status": "connected",
                    "detail": "PostgreSQL connection succeeded.",
                },
            ),
            patch(
                "app.services.health_service.check_qdrant_connection",
                return_value={
                    "status": "connected",
                    "detail": "Qdrant is reachable (1 existing collections).",
                    "collection_config": {
                        "collection_name": "document_chunks",
                        "vector_size": 768,
                        "distance_metric": "Cosine",
                    },
                },
            ),
        ):
            r_ok = client.get("/internal/health", headers=_auth_headers())

        assert r_ok.status_code == 200
        ok_body = r_ok.json()
        assert ok_body["status"] == "ok"
        assert "app_name" in ok_body
        assert "environment" in ok_body
        assert "version" in ok_body
        assert ok_body["services"]["backend"]["status"] == "connected"
        assert ok_body["services"]["postgresql"]["status"] == "connected"
        assert ok_body["services"]["qdrant"]["status"] == "connected"
        assert ok_body["services"]["qdrant"]["collection_config"]["collection_name"] == "document_chunks"
        assert _TEST_INTERNAL_KEY not in r_ok.text
        assert _TEST_GEMINI_KEY not in r_ok.text
        assert "postgresql://" not in r_ok.text
        assert "postgresql+psycopg://" not in r_ok.text

        with (
            patch(
                "app.services.health_service.check_database_connection",
                return_value={"status": "unavailable", "detail": "PostgreSQL offline"},
            ),
            patch(
                "app.services.health_service.check_qdrant_connection",
                return_value={
                    "status": "unavailable",
                    "detail": "Qdrant offline",
                    "collection_config": {
                        "collection_name": "document_chunks",
                        "vector_size": 768,
                        "distance_metric": "Cosine",
                    },
                },
            ),
        ):
            r_deg = client.get("/internal/health", headers=_auth_headers())

        assert r_deg.status_code == 200
        deg_body = r_deg.json()
        assert deg_body["status"] == "ok"
        assert deg_body["services"]["backend"]["status"] == "connected"
        assert deg_body["services"]["postgresql"]["status"] == "unavailable"
        assert deg_body["services"]["qdrant"]["status"] == "unavailable"
    finally:
        app.dependency_overrides.clear()


# ---------------------------------------------------------------------------
# Backward compatibility for existing public routes
# ---------------------------------------------------------------------------


def test_public_chat_agent_and_health_routes_remain_accessible_without_internal_key():
    mock_rag = MagicMock()
    mock_rag.answer_question.return_value = RAGQueryResult(
        question="Hi",
        answer="Hello [doc.pdf, Page 1].",
        citations=[],
        used_fallback=False,
        retrieved_chunks_count=1,
    )
    mock_agent = MagicMock()
    mock_agent.run.return_value = MainAgentResult(
        status="answered",
        original_question="Hi",
        final_query="Hi",
        answer="Hello [doc.pdf, Page 1].",
        used_fallback=False,
        retrieved_chunks_count=1,
        attempts_used=1,
    )
    client, _, _, _, _ = _setup_client(mock_rag=mock_rag, mock_agent=mock_agent)
    try:
        assert client.post("/api/chat/query", json={"question": "Hi"}).status_code == 200
        assert client.post("/api/agent/query", json={"question": "Hi"}).status_code == 200
        with (
            patch(
                "app.services.health_service.check_database_connection",
                return_value={"status": "connected", "detail": "ok"},
            ),
            patch(
                "app.services.health_service.check_qdrant_connection",
                return_value={"status": "connected", "detail": "ok", "collection_config": None},
            ),
        ):
            assert client.get("/api/health").status_code == 200
    finally:
        app.dependency_overrides.clear()


# ---------------------------------------------------------------------------
# POST /internal/memory/summarize tests (stateless, no DB, X-Internal-API-Key)
# ---------------------------------------------------------------------------


def test_internal_memory_summarize_requires_valid_internal_key():
    from app.api.routes.internal_ai import get_llm_service

    mock_llm = MagicMock()
    client, _, _, _, _ = _setup_client()
    app.dependency_overrides[get_llm_service] = lambda: mock_llm
    try:
        payload = {"turns": [{"user_content": "Hi", "assistant_content": "Hello"}]}

        res_missing = client.post("/internal/memory/summarize", json=payload)
        assert res_missing.status_code == 401

        res_wrong = client.post(
            "/internal/memory/summarize",
            json=payload,
            headers=_auth_headers(_WRONG_INTERNAL_KEY),
        )
        assert res_wrong.status_code == 401
        mock_llm.summarize_conversation.assert_not_called()
    finally:
        app.dependency_overrides.clear()


def test_internal_memory_summarize_success_without_db_session():
    from unittest.mock import AsyncMock
    from app.api.routes.internal_ai import get_llm_service

    mock_llm = MagicMock()
    mock_llm.summarize_conversation = AsyncMock(
        return_value="User asked about PCA; explained dimensionality reduction."
    )
    cfg = _make_settings()
    app.dependency_overrides[get_internal_auth_settings] = lambda: cfg
    app.dependency_overrides[get_llm_service] = lambda: mock_llm
    # Prove endpoint does not invoke get_db
    app.dependency_overrides[get_db] = lambda: (_ for _ in ()).throw(
        AssertionError("get_db must not be called")
    )
    client = TestClient(app)
    try:
        res = client.post(
            "/internal/memory/summarize",
            json={
                "previous_summary": "Earlier ML discussion.",
                "turns": [
                    {
                        "user_content": "What is PCA?",
                        "assistant_content": "PCA reduces dimensionality.",
                    }
                ],
            },
            headers=_auth_headers(),
        )
        assert res.status_code == 200
        assert res.json() == {
            "summary_text": "User asked about PCA; explained dimensionality reduction."
        }
        mock_llm.summarize_conversation.assert_awaited_once()
    finally:
        app.dependency_overrides.clear()


def test_internal_memory_summarize_validates_payload_and_maps_llm_errors_safely():
    from unittest.mock import AsyncMock
    from app.api.routes.internal_ai import get_llm_service

    mock_llm = MagicMock()
    mock_llm.summarize_conversation = AsyncMock(
        side_effect=LLMServiceError(f"Gemini quota failed {_TEST_GEMINI_KEY}")
    )
    client, _, _, _, _ = _setup_client()
    app.dependency_overrides[get_llm_service] = lambda: mock_llm
    try:
        # Empty turns -> 422
        res_empty = client.post(
            "/internal/memory/summarize",
            json={"turns": []},
            headers=_auth_headers(),
        )
        assert res_empty.status_code == 422

        # Forbidden DB ID -> 422
        res_extra = client.post(
            "/internal/memory/summarize",
            json={
                "conversation_id": str(uuid.uuid4()),
                "turns": [{"user_content": "Q", "assistant_content": "A"}],
            },
            headers=_auth_headers(),
        )
        assert res_extra.status_code == 422

        # LLMServiceError -> 503 with redacted key
        res_err = client.post(
            "/internal/memory/summarize",
            json={"turns": [{"user_content": "Q", "assistant_content": "A"}]},
            headers=_auth_headers(),
        )
        assert res_err.status_code == 503
        assert _TEST_GEMINI_KEY not in res_err.text
        assert "[REDACTED]" in res_err.text
    finally:
        app.dependency_overrides.clear()
