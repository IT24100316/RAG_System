# Phase 4.6 – Single Main Agent & Agent API Integration Design

**Project:** Advanced Agentic Text-based RAG System  
**Phase Status:** Step 1 – Read-Only Architecture Audit & Design (Not Yet Implemented)  
**Last Updated:** 2026-12-06

---

## 1. Objective & Architectural Rules

Phase 4.6 integrates the completed Phase 4 components into a single coordinated Agentic RAG workflow exposed via a new Agent API endpoint, while preserving the Phase 2/3 Basic RAG pipeline and existing `/api/chat/query` contract.

### Mandatory Rules
- **Single Retrieval & Generation Pipeline:** `FullRAGTool` continues calling `RAGQueryService.answer_question(db, query)` directly; no second retrieval pipeline and no internal HTTP calls to `/api/chat/query`.
- **Single Tool:** `FullRAGTool` is the only external tool; `QueryUnderstandingComponent`, `PlannerComponent`, and `AnswerEvaluator` remain internal components.
- **Strict Responsibility Boundaries:**
  - `QueryUnderstandingComponent` analyzes intent, validity, clarification need, and conservative rewriting.
  - `PlannerComponent` owns `max_attempts`, `attempt_count`, duplicate-query detection, and all `PlannerAction` decisions.
  - `FullRAGTool` executes the locked Basic RAG pipeline and returns `FullRAGToolResult` (including `retrieved_chunks`).
  - `AnswerEvaluator` evaluates `FullRAGToolResult` and maps to `EvaluationSummary` via `to_evaluation_summary()`.
  - `MainAgent` orchestrates data flow and loop execution without duplicating component logic.
- **Backward Compatibility:** `/api/chat/query`, `ChatQueryRequest`, and `ChatQueryResponse` remain completely unchanged.

---

## 2. Existing Architecture Audit (Verified in Source Code)

### 2.1 Component Interfaces & Signatures
1. **`QueryUnderstandingComponent`** ([query_understanding.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/agents/query_understanding.py)):
   - `__init__(self, settings: Optional[Settings] = None, *, client: Optional[Any] = None, max_retries: int = 2, base_retry_delay_sec: float = 1.0, sleep_fn: Callable[[float], None] = time.sleep)`
   - `analyze(self, query: str) -> QueryUnderstandingResult`
   - Returns `QueryUnderstandingResult` (`original_query`, `final_query`, `intent`, `needs_rewrite`, `rewrite_reason`, `is_valid`, `clarification_needed`, `clarification_question`, `used_llm`, `fallback_applied`, `model`, `latency_ms`).
2. **`PlannerComponent`** ([planner.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/agents/planner.py)):
   - `__init__(self, *, max_attempts: int = 2)`
   - `plan(self, query_understanding: QueryUnderstandingResult, *, evaluation: Optional[EvaluationSummary] = None, attempt_count: int = 0, tried_queries: Sequence[str] = ()) -> PlannerDecision`
   - `PlannerAction`: `"CALL_RAG" | "ASK_CLARIFICATION" | "RETURN_INVALID" | "REWRITE_AND_RETRY" | "ACCEPT_RESULT" | "ABSTAIN"`
   - `PlannerDecision`: `action`, `query_to_use`, `reason`, `attempt_number`, `max_attempts`, `can_retry`, `clarification_question`.
3. **`FullRAGTool`** ([full_rag_tool.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/tools/full_rag_tool.py)):
   - `__init__(self, *, rag_service: Optional[RAGQueryService] = None, settings: Optional[Settings] = None)`
   - `run(self, db: Session, query: str, *, original_question: Optional[str] = None) -> FullRAGToolResult`
   - Returns `FullRAGToolResult` (`original_question`, `executed_query`, `answer`, `citations: list[ToolCitation]`, `retrieved_chunks: list[ToolEvidenceChunk]`, `citation_count`, `similarity_scores`, `top_score`, `used_fallback`, `retrieved_chunks_count`, `model`, `temperature`, `success`, `error_type`, `error_message`, `latency_ms`).
   - Catches `RAGQueryError`, `QdrantServiceError`, `EmbeddingServiceError`, `LLMServiceError`, and unexpected `Exception`, returning `success=False` with secret-sanitized `error_message`. Does not modify or close the caller's `db` session.
4. **`AnswerEvaluator`** ([evaluator.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/agents/evaluator.py)):
   - `__init__(self, settings: Optional[Settings] = None, *, client: Optional[Any] = None, max_retries: int = 2, base_retry_delay_sec: float = 1.0, sleep_fn: Callable[[float], None] = time.sleep)`
   - `evaluate(self, rag_result: FullRAGToolResult) -> AnswerEvaluatorResult`
   - `AnswerEvaluatorResult.to_evaluation_summary() -> EvaluationSummary`

### 2.2 Existing API, Schemas & DI Conventions
- **FastAPI App** ([main.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/main.py)): Registers routers under `prefix="/api"` (`health_router`, `documents_router`, `chat_router`).
- **Chat Route** ([chat.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/api/routes/chat.py)): `router = APIRouter(prefix="/chat", tags=["Chat"])`, `POST /api/chat/query`, uses `db: Session = Depends(get_db)` and overridable service provider `get_rag_query_service()`.
- **Chat Schemas** ([chat.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/schemas/chat.py)): `ChatQueryRequest`, `CitationResponse`, `ChatQueryResponse`.

---

## 3. Proposed Main Agent Architecture

- **Location:** `backend/app/agents/main_agent.py` (exported from `backend/app/agents/__init__.py`).
- **Classes:**
  - `MainAgentStatus = Literal["answered", "clarification_needed", "invalid_query", "abstained", "error"]`
  - `MainAgentResult(BaseModel)`:
    - `status: MainAgentStatus`
    - `original_question: str`
    - `final_query: Optional[str] = None`
    - `answer: str = ""`
    - `citations: list[ToolCitation] = Field(default_factory=list)`
    - `clarification_question: Optional[str] = None`
    - `reason: Optional[str] = None`
    - `used_fallback: bool = False`
    - `retrieved_chunks_count: int = 0`
    - `attempts_used: int = 0`
    - `tried_queries: list[str] = Field(default_factory=list)`
    - `latency_ms: float = 0.0`
  - `MainAgent`:
    - Constructor:
      ```python
      def __init__(
          self,
          *,
          query_understanding: Optional[QueryUnderstandingComponent] = None,
          planner: Optional[PlannerComponent] = None,
          rag_tool: Optional[FullRAGTool] = None,
          evaluator: Optional[AnswerEvaluator] = None,
          settings: Optional[Settings] = None,
      )
      ```
    - Main method: `run(self, db: Session, question: str) -> MainAgentResult`.

---

## 4. End-to-End Orchestration Workflow

1. **Query Understanding:** `qu_res = self._query_understanding.analyze(question)`.
2. **Initial Planning (`evaluation=None`):** `decision = self._planner.plan(qu_res, evaluation=None, attempt_count=0, tried_queries=())`.
3. **Immediate Non-Retrieval Branches:**
   - `RETURN_INVALID` → return `MainAgentResult(status="invalid_query", original_question=qu_res.original_query, reason=decision.reason, ...)`.
   - `ASK_CLARIFICATION` → return `MainAgentResult(status="clarification_needed", original_question=qu_res.original_query, clarification_question=decision.clarification_question, reason=decision.reason, ...)`.
   - `ABSTAIN` → return `MainAgentResult(status="abstained", ...)`.
4. **Retrieval + Evaluation Loop (`decision.action in {"CALL_RAG", "REWRITE_AND_RETRY"}`):**
   - Defense-in-depth loop guard: break to abstention if `not decision.query_to_use` or `attempt_count >= self._planner.max_attempts`.
   - Update state: `attempt_count = decision.attempt_number`, `tried_queries.append(decision.query_to_use)`.
   - Invoke tool: `rag_res = self._rag_tool.run(db, decision.query_to_use, original_question=qu_res.original_query or question)`.
   - Evaluate: `eval_res = self._evaluator.evaluate(rag_res)`.
   - Re-plan: `decision = self._planner.plan(qu_res, evaluation=eval_res.to_evaluation_summary(), attempt_count=attempt_count, tried_queries=tried_queries)`.
5. **Terminal Outcomes:**
   - `ACCEPT_RESULT` → return `MainAgentResult(status="answered", original_question=qu_res.original_query, final_query=rag_res.executed_query, answer=rag_res.answer, citations=rag_res.citations, reason=decision.reason, used_fallback=rag_res.used_fallback, retrieved_chunks_count=rag_res.retrieved_chunks_count, attempts_used=attempt_count, tried_queries=tried_queries, ...)`.
   - `ABSTAIN` (or any non-retryable terminal state) → if `rag_res` failed (`not rag_res.success`) or `eval_res.overall_status == "error"`, return `status="abstained"` (or `"error"` on unexpected unhandled exception) with a safe fallback message (`FALLBACK_ANSWER` when abstaining without a safe RAG fallback answer), `citations=[]`, `used_fallback=True`, and `reason=decision.reason`.

### Loop Safety & Query Preservation
- `original_question` is preserved in `qu_res.original_query` and passed into every `FullRAGTool.run(..., original_question=...)` call so `AnswerEvaluator` always evaluates against the user's true question.
- `PlannerComponent` enforces `attempt_count < max_attempts` (`default=2`) and normalized duplicate-query prevention against `tried_queries`; `MainAgent` adds a defensive iteration cap (`max_attempts`) so infinite loops are impossible.

### Error Handling Strategy
- `QueryUnderstandingComponent`, `FullRAGTool`, and `AnswerEvaluator` already implement internal fail-safe handling and secret redaction.
- `MainAgent.run()` wraps unexpected exceptions from any component in a top-level `try/except`, logs a sanitized error, and returns `MainAgentResult(status="error", ...)` without leaking secrets or leaving DB transactions dirty.

---

## 5. Proposed Agent API Design

- **Endpoint:** `POST /api/agent/query`
- **Route Module:** `backend/app/api/routes/agent.py` (`router = APIRouter(prefix="/agent", tags=["Agent"])`), mounted in `backend/app/main.py` with `prefix="/api"`.
- **Dependency Injection:**
  - `db: Session = Depends(get_db)`
  - `main_agent: MainAgent = Depends(get_main_agent)` (overridable in FastAPI `TestClient` tests, matching `get_rag_query_service()` in `chat.py`).
- **Schemas (`backend/app/schemas/agent.py`):**
  - `AgentQueryRequest(BaseModel)`: `question: str = Field(..., min_length=1, max_length=2000)` with `strip_question` validator (matching `ChatQueryRequest`).
  - `AgentQueryResponse(BaseModel)`:
    - `status: Literal["answered", "clarification_needed", "invalid_query", "abstained", "error"]`
    - `original_question: str`
    - `final_query: Optional[str] = None`
    - `answer: str = ""`
    - `citations: List[CitationResponse] = Field(default_factory=list)` (reusing `CitationResponse` from `app.schemas.chat`)
    - `clarification_question: Optional[str] = None`
    - `reason: Optional[str] = None`
    - `used_fallback: bool = False`
    - `retrieved_chunks_count: int = 0`
    - `attempts_used: int = 0`
- **Information Hiding:** Does **not** expose internal `AnswerEvaluatorResult` scores, `tried_queries`, or raw `retrieved_chunks` text.

---

## 6. Recommended Folder Structure

- `backend/app/agents/main_agent.py` *(new)*
- `backend/app/agents/__init__.py` *(export `MainAgent`, `MainAgentResult`, `MainAgentStatus`)*
- `backend/app/schemas/agent.py` *(new)*
- `backend/app/api/routes/agent.py` *(new)*
- `backend/app/main.py` *(register `agent_router` under `/api`)*
- `backend/tests/unit/test_main_agent.py` *(new)*
- `backend/tests/unit/test_agent_routes.py` *(new)*

All existing `tools/`, `services/`, `chat.py`, `schemas/chat.py`, `models/`, `core/`, and frontend files remain untouched.

---

## 7. Testing Strategy (Mocked External Services)

1. Invalid or empty user question (`invalid_query`).
2. Clear query requiring no rewrite (`final_query == original_question`).
3. Query requiring rewrite (preserves `original_question`, executes `final_query`).
4. Clarification request (`clarification_needed` with `clarification_question`, 0 RAG calls).
5. Successful RAG retrieval and satisfactory answer (`answered` with citations).
6. Unsatisfactory answer triggering retry (`REWRITE_AND_RETRY`).
7. Retry with distinct `suggested_query` succeeding on attempt 2.
8. Duplicate-query prevention (`ABSTAIN` enforced by `PlannerComponent`).
9. Maximum retry limit (`max_attempts=2` enforced by `PlannerComponent`).
10. Evaluator abstention (`abstained`).
11. `FullRAGTool` execution failure (`success=False` → safe abstention/error handling).
12. `QueryUnderstandingComponent` failure / unexpected exception handling.
13. `AnswerEvaluator` failure (`uncertainty=True`, `overall_status="error"` → safe abstention).
14. All `PlannerAction` branches handled cleanly by `MainAgent`.
15. `POST /api/agent/query` schema validation (`200` for answered/clarification/invalid/abstained/error, `422` for empty/oversized payload) and response serialization.
16. Existing `POST /api/chat/query` backward compatibility verified unchanged.

---

## 8. Design Questions / Risks to Confirm Before Implementation

1. **HTTP Status for `invalid_query` / `error` in `/api/agent/query`:** Returning HTTP `200` with `status="invalid_query"` / `status="abstained"` / `status="error"` (while Pydantic rejects empty/over-2000-char payloads with `422`) provides a uniform structured contract for the future frontend, whereas `chat.py` raises `422`/`502`/`503`. Confirm if HTTP `200` with typed `AgentQueryResponse.status` is preferred.
2. **Abstention `answer` text:** When `MainAgent` abstains after a failed `FullRAGTool` or Evaluator error (where `rag_res.answer` may be empty or ungrounded), confirm returning `FALLBACK_ANSWER` from `app.services.llm_service` as the user-facing `answer` field.
