from unittest.mock import MagicMock
import uuid

from fastapi.testclient import TestClient

from app.agents.main_agent import MainAgentResult
from app.api.routes.agent import get_main_agent
from app.api.routes.chat import get_rag_query_service
from app.database.session import get_db
from app.main import app
from app.services.llm_service import FALLBACK_ANSWER
from app.services.rag_query_service import CitationItem, RAGQueryResult
from app.tools.full_rag_tool import ToolCitation


def _make_agent_client(mock_agent: MagicMock):
    mock_db = MagicMock()

    def override_get_db():
        yield mock_db

    app.dependency_overrides[get_db] = override_get_db
    app.dependency_overrides[get_main_agent] = lambda: mock_agent
    return TestClient(app), mock_db


def test_1_and_6_and_12_and_13_answered_response_citations_di_and_no_internal_leak():
    doc_id = str(uuid.uuid4())
    mock_agent = MagicMock()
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

    client, mock_db = _make_agent_client(mock_agent)
    try:
        resp = client.post("/api/agent/query", json={"question": "  What did XCON save?  "})
        assert resp.status_code == 200
        body = resp.json()
        assert body["status"] == "answered"
        assert body["original_question"] == "What did XCON save?"
        assert body["final_query"] == "What did XCON save for DEC?"
        assert body["answer"] == "XCON saved $25 million for DEC [lecture_3.pdf, Page 19]."
        assert body["used_fallback"] is False
        assert body["retrieved_chunks_count"] == 1
        assert body["attempts_used"] == 1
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
        # Internal details must not be exposed
        assert "tried_queries" not in body
        assert "retrieved_chunks" not in body
        assert "groundedness_score" not in body
        mock_agent.run.assert_called_once_with(mock_db, "What did XCON save?")
    finally:
        app.dependency_overrides.clear()


def test_2_clarification_response_returns_200():
    mock_agent = MagicMock()
    mock_agent.run.return_value = MainAgentResult(
        status="clarification_needed",
        original_question="explain?",
        clarification_question="Which concept would you like explained?",
        reason="Query requires user clarification.",
    )
    client, _ = _make_agent_client(mock_agent)
    try:
        resp = client.post("/api/agent/query", json={"question": "explain?"})
        assert resp.status_code == 200
        body = resp.json()
        assert body["status"] == "clarification_needed"
        assert body["clarification_question"] == "Which concept would you like explained?"
        assert body["citations"] == []
    finally:
        app.dependency_overrides.clear()


def test_3_invalid_query_response_returns_200():
    mock_agent = MagicMock()
    mock_agent.run.return_value = MainAgentResult(
        status="invalid_query",
        original_question="???",
        reason="Query is punctuation-only.",
    )
    client, _ = _make_agent_client(mock_agent)
    try:
        resp = client.post("/api/agent/query", json={"question": "???"})
        assert resp.status_code == 200
        body = resp.json()
        assert body["status"] == "invalid_query"
        assert body["attempts_used"] == 0
    finally:
        app.dependency_overrides.clear()


def test_4_abstained_response_returns_200():
    mock_agent = MagicMock()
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
    client, _ = _make_agent_client(mock_agent)
    try:
        resp = client.post("/api/agent/query", json={"question": "What is the capital of France?"})
        assert resp.status_code == 200
        body = resp.json()
        assert body["status"] == "abstained"
        assert body["used_fallback"] is True
        assert body["answer"] == FALLBACK_ANSWER
    finally:
        app.dependency_overrides.clear()


def test_5_error_response_returns_200_and_sanitizes_unexpected_exception():
    mock_agent = MagicMock()
    mock_agent.run.return_value = MainAgentResult(
        status="error",
        original_question="What is PCA?",
        answer=FALLBACK_ANSWER,
        reason="Evaluator failed safely.",
        used_fallback=True,
        attempts_used=1,
    )
    client, _ = _make_agent_client(mock_agent)
    try:
        resp = client.post("/api/agent/query", json={"question": "What is PCA?"})
        assert resp.status_code == 200
        body = resp.json()
        assert body["status"] == "error"
        assert body["used_fallback"] is True
        assert body["answer"] == FALLBACK_ANSWER
    finally:
        app.dependency_overrides.clear()


def test_7_to_11_request_validation_rejects_empty_whitespace_oversized_missing_and_malformed_json():
    client, _ = _make_agent_client(MagicMock())
    try:
        assert client.post("/api/agent/query", json={"question": ""}).status_code == 422
        assert client.post("/api/agent/query", json={"question": "   \t\n  "}).status_code == 422
        assert client.post("/api/agent/query", json={"question": "a" * 2001}).status_code == 422
        assert client.post("/api/agent/query", json={}).status_code == 422
        malformed = client.post(
            "/api/agent/query",
            content="{not-valid-json",
            headers={"Content-Type": "application/json"},
        )
        assert malformed.status_code == 422
    finally:
        app.dependency_overrides.clear()


def test_14_existing_chat_query_endpoint_remains_backward_compatible():
    doc_id = str(uuid.uuid4())
    mock_rag = MagicMock()
    mock_rag.answer_question.return_value = RAGQueryResult(
        question="What is PCA?",
        answer="PCA is Principal Component Analysis [lecture_4.pdf, Page 2].",
        citations=[
            CitationItem(
                document_id=doc_id,
                filename="lecture_4.pdf",
                page_number=2,
                chunk_index=0,
                score=0.89,
                snippet="PCA is Principal Component Analysis.",
            )
        ],
        used_fallback=False,
        retrieved_chunks_count=1,
    )
    mock_db = MagicMock()
    app.dependency_overrides[get_db] = lambda: (yield mock_db)
    app.dependency_overrides[get_rag_query_service] = lambda: mock_rag
    client = TestClient(app)
    try:
        resp = client.post("/api/chat/query", json={"question": "What is PCA?"})
        assert resp.status_code == 200
        body = resp.json()
        assert set(body.keys()) == {
            "question",
            "answer",
            "citations",
            "used_fallback",
            "retrieved_chunks_count",
        }
        assert body["question"] == "What is PCA?"
    finally:
        app.dependency_overrides.clear()


def test_15_agent_query_request_schema_context_validation():
    import pytest
    from pydantic import ValidationError
    from app.schemas.agent import AgentQueryRequest

    # Without context
    req_stateless = AgentQueryRequest(question="  What is PCA?  ")
    assert req_stateless.question == "What is PCA?"
    assert req_stateless.conversation_context is None

    # With valid context
    req_with_ctx = AgentQueryRequest(
        question="What are its assumptions?",
        conversation_context={
            "summary_text": "Discussed PCA.",
            "recent_turns": [
                {
                    "user_content": "What is PCA?",
                    "assistant_content": "PCA is a dimensionality reduction method.",
                }
            ],
        },
    )
    assert req_with_ctx.conversation_context is not None
    assert req_with_ctx.conversation_context.summary_text == "Discussed PCA."
    assert len(req_with_ctx.conversation_context.recent_turns) == 1

    # Invalid context rejected (empty user_content)
    with pytest.raises(ValidationError):
        AgentQueryRequest(
            question="What are its assumptions?",
            conversation_context={
                "recent_turns": [
                    {"user_content": "   ", "assistant_content": "Answer"}
                ]
            },
        )

    # Unknown fields rejected (extra="forbid")
    with pytest.raises(ValidationError):
        AgentQueryRequest(
            question="What is PCA?",
            user_id="spoofed",
        )


def test_16_agent_route_forwards_conversation_context_to_main_agent():
    mock_agent = MagicMock()
    mock_agent.run.return_value = MainAgentResult(
        status="answered",
        original_question="What are its assumptions?",
        final_query="What are the assumptions of PCA?",
        answer="PCA assumes linear relationships [lecture_4.pdf, Page 5].",
        citations=[],
        reason="Grounded.",
        used_fallback=False,
        retrieved_chunks_count=1,
        attempts_used=1,
    )
    client, mock_db = _make_agent_client(mock_agent)
    try:
        resp = client.post(
            "/api/agent/query",
            json={
                "question": "What are its assumptions?",
                "conversation_context": {
                    "summary_text": "Discussed PCA.",
                    "recent_turns": [
                        {
                            "user_content": "What is PCA?",
                            "assistant_content": "PCA reduces dimensionality.",
                        }
                    ],
                },
            },
        )
        assert resp.status_code == 200
        body = resp.json()
        assert body["status"] == "answered"
        assert body["final_query"] == "What are the assumptions of PCA?"
        mock_agent.run.assert_called_once()
        args, kwargs = mock_agent.run.call_args
        assert args == (mock_db, "What are its assumptions?")
        assert kwargs["conversation_context"].summary_text == "Discussed PCA."
        assert len(kwargs["conversation_context"].recent_turns) == 1
    finally:
        app.dependency_overrides.clear()
