# Phase 4.6 – Step 2: Agent API Integration

**Project:** Advanced Agentic Text-based RAG System  
**Phase Status:** Step 2 Completed (Agent API Route, Schemas & Unit Tests Verified)  
**Reference Documents:** [PHASE_4_6_DESIGN.md](file:///d:/EDUCATION/SLIIT/project/RAG_System/docs/PHASE_4_6_DESIGN.md), [PHASE_4_6_STEP_1_README.md](file:///d:/EDUCATION/SLIIT/project/RAG_System/docs/PHASE_4_6_STEP_1_README.md)

---

## 1. Endpoint & Request/Response Contract

- **Endpoint:** `POST /api/agent/query`
- **Route Module:** [agent.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/api/routes/agent.py) (`router = APIRouter(prefix="/agent", tags=["Agent"])`), registered in [main.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/main.py) under `prefix="/api"`.
- **Request Schema (`AgentQueryRequest` in [agent.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/schemas/agent.py)):**
  - `question: str` (`min_length=1`, `max_length=2000`)
  - Strips leading/trailing whitespace before validation, matching `ChatQueryRequest`.
- **Response Schema (`AgentQueryResponse` in [agent.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/schemas/agent.py)):**
  - `status`: `MainAgentStatus` (`"answered" | "clarification_needed" | "invalid_query" | "abstained" | "error"`)
  - `original_question`: `str`
  - `final_query`: `Optional[str]`
  - `answer`: `str`
  - `citations`: `List[CitationResponse]` (reused from `app.schemas.chat`)
  - `clarification_question`: `Optional[str]`
  - `reason`: `Optional[str]`
  - `used_fallback`: `bool`
  - `retrieved_chunks_count`: `int`
  - `attempts_used`: `int`

Internal `AnswerEvaluator` scores, raw `retrieved_chunks` text, and `tried_queries` are **not** exposed.

---

## 2. Dependency Injection

- `db: Session = Depends(get_db)` — preserves caller/FastAPI SQLAlchemy session lifecycle.
- `main_agent: MainAgent = Depends(get_main_agent)` — `get_main_agent()` returns `MainAgent()` and is overridable in `TestClient` tests via `app.dependency_overrides[get_main_agent]`.

---

## 3. Status Handling & Validation Behavior

- **HTTP `200 OK`:** Returned for all valid request payloads across every `MainAgentStatus` (`answered`, `clarification_needed`, `invalid_query`, `abstained`, `error`). If an unexpected exception escapes `main_agent.run()`, `query_agent()` catches it, sanitizes any secrets via `_sanitize_error()`, and returns HTTP `200` with `status="error"`, `used_fallback=True`, and `answer=FALLBACK_ANSWER`.
- **HTTP `422 Unprocessable Entity`:** Returned automatically by FastAPI/Pydantic for empty strings, whitespace-only strings, strings exceeding `2000` characters, missing `question`, or malformed JSON bodies.

---

## 4. Backward Compatibility

- Existing `POST /api/chat/query` ([chat.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/api/routes/chat.py)) and its schemas ([chat.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/schemas/chat.py)) were **not** modified.
- Frontend files were **not** modified.

---

## 5. Files Created and Modified

- **Created:** [agent.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/schemas/agent.py) (`AgentQueryRequest`, `AgentQueryResponse`)
- **Created:** [agent.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/api/routes/agent.py) (`POST /api/agent/query`, `get_main_agent`)
- **Modified:** [main.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/main.py) (registered `agent_router` under `/api`)
- **Created:** [test_agent_routes.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/tests/unit/test_agent_routes.py)
- **Created:** [PHASE_4_6_STEP_2_README.md](file:///d:/EDUCATION/SLIIT/project/RAG_System/docs/PHASE_4_6_STEP_2_README.md)

---

## 6. Test Results

- **Agent route unit tests** (`tests/unit/test_agent_routes.py`): **7 passed, 0 failed, 0 skipped** (covering all 14 scenarios: `answered`, `clarification_needed`, `invalid_query`, `abstained`, `error`, citation serialization, no internal leaks, empty/whitespace/oversized/missing/malformed `422` validation, `get_main_agent` and `get_db` DI overrides, and `/api/chat/query` backward compatibility).
- **Existing Chat route unit tests** (`tests/unit/test_chat_routes.py`): **4 passed, 0 failed, 0 skipped**.
- **Full backend unit test suite** (`tests/unit`): **187 passed, 0 failed, 0 skipped**.

---

## 7. Limitations

- Route unit tests mock `MainAgent`, `RAGQueryService`, and `Session` and do not call live Gemini, Qdrant, or Supabase services.
- `POST /api/agent/query` is unauthenticated during local Phase 4 development (matching `/api/chat/query`).
- Frontend integration with `POST /api/agent/query` is not implemented yet.
