# Phase 4.6 – Single Main Agent & Agent API Integration

**Project:** Advanced Agentic Text-based RAG System  
**Phase Status:** Completed (Implementation, Qdrant Proxy Fix, Unit Tests & Integration Verification Complete)  
**Last Updated:** 2026-12-07

---

## 1. Architecture & Component Responsibilities

Phase 4.6 integrates the Phase 4 components into one coordinated Agentic RAG workflow while keeping the Phase 2/3 Basic RAG pipeline and `/api/chat/query` untouched:

- **`QueryUnderstandingComponent`** ([query_understanding.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/agents/query_understanding.py)): Classifies intent, validates queries, detects clarification needs, and performs conservative rewriting.
- **`PlannerComponent`** ([planner.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/agents/planner.py)): Owns retry decision-making, maximum-attempt policy (`max_attempts=2`), and normalized duplicate-query prevention. `MainAgent` maintains orchestration state, including `attempt_count` and `tried_queries`. (`PlannerAction` transitions: `CALL_RAG`, `ASK_CLARIFICATION`, `RETURN_INVALID`, `REWRITE_AND_RETRY`, `ACCEPT_RESULT`, `ABSTAIN`).
- **`FullRAGTool`** ([full_rag_tool.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/tools/full_rag_tool.py)): Directly invokes `RAGQueryService.answer_question(db, query)` and exposes `FullRAGToolResult` (including `retrieved_chunks`).
- **`AnswerEvaluator`** ([evaluator.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/agents/evaluator.py)): Performs deterministic pre-checks (tool errors, empty-evidence immediate abstention, inline citation reference validation) and Stage 2 Gemini structured evaluation (including Rule 7 guidance for non-fallback incomplete answers), bridging to `PlannerComponent` via `to_evaluation_summary()`.
- **`MainAgent`** ([main_agent.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/agents/main_agent.py)): Deterministic Python orchestrator coordinating all four components without adding a second LLM agent or retrieval pipeline.

---

## 2. `MainAgent` Workflow

`MainAgent.run(db: Session, question: str) -> MainAgentResult`:

1. Analyzes `question` via `QueryUnderstandingComponent.analyze(question)` and preserves `original_question`.
2. Obtains initial `PlannerDecision` via `PlannerComponent.plan(qu_res, evaluation=None, attempt_count=0, tried_queries=())`.
3. Handles immediate non-retrieval decisions (`RETURN_INVALID` → `invalid_query`, `ASK_CLARIFICATION` → `clarification_needed`, `ABSTAIN` → `abstained`).
4. Loops on `CALL_RAG` / `REWRITE_AND_RETRY` with a defensive iteration cap (`max_attempts`):
   - Invokes `FullRAGTool.run(db, query_candidate, original_question=original_question)`.
   - Evaluates `FullRAGToolResult` via `AnswerEvaluator.evaluate(last_rag_res)`.
   - Passes `last_eval_res.to_evaluation_summary()` to `PlannerComponent.plan(...)`.
5. Returns `MainAgentResult` with `status="answered"` on `ACCEPT_RESULT`, `status="abstained"` (using safe fallback / `FALLBACK_ANSWER`, `citations=[]`) on `ABSTAIN`, or `status="error"` with secret-redacted `reason` on unexpected component exceptions.

---

## 3. Agent API Endpoint & Request/Response Behavior

- **Endpoint:** `POST /api/agent/query` ([agent.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/api/routes/agent.py), registered in [main.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/main.py) under `/api`).
- **Dependency Injection:** `db: Session = Depends(get_db)` and `main_agent: MainAgent = Depends(get_main_agent)` (overridable for testing).
- **Request (`AgentQueryRequest` in [agent.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/schemas/agent.py)):** `question: str` (`min_length=1`, `max_length=2000`, whitespace-stripped; returns HTTP `422` for empty, whitespace-only, oversized, missing, or malformed JSON payloads).
- **Response (`AgentQueryResponse`):** Returns HTTP `200` for valid request payloads across all `MainAgentStatus` values (`answered`, `clarification_needed`, `invalid_query`, `abstained`, `error`), reusing `CitationResponse` from [chat.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/schemas/chat.py) and omitting internal evaluator scores, raw retrieved chunk text, and `tried_queries`.

---

## 4. Qdrant Localhost Proxy Fix & Live Verification

- **Root Cause ([PHASE_4_6_QDRANT_PROXY_ROOT_CAUSE_AUDIT.md](file:///d:/EDUCATION/SLIIT/project/RAG_System/docs/PHASE_4_6_QDRANT_PROXY_ROOT_CAUSE_AUDIT.md)):** Proxied shells injecting `HTTP_PROXY`/`HTTPS_PROXY` without `NO_PROXY` caused `qdrant-client==1.12.1` (`httpx==0.28.1`, `trust_env=True` default) to route `http://localhost:6333` through the HTTP proxy (`403 Forbidden: Port 6333 not allowed for HTTP`).
- **Fix ([qdrant_service.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/services/qdrant_service.py), [PHASE_4_6_QDRANT_PROXY_FIX_README.md](file:///d:/EDUCATION/SLIIT/project/RAG_System/docs/PHASE_4_6_QDRANT_PROXY_FIX_README.md)):** `get_qdrant_client()` passes `trust_env=False` **only** when `QDRANT_URL` or `QDRANT_HOST` resolves to a loopback host (`localhost`, `127.0.0.1`, `::1`), preserving `trust_env=True` for remote Qdrant Cloud URLs.
- **Verification:** `tests/integration/test_connections.py -m integration -v` passed (**2 passed, 0 failed**) with `NO_PROXY` and `no_proxy` unset.

---

## 5. Integration Test Scenarios & Actual Results

All live retrieval tests used `AI__ML_lecture_3.pdf` (`id: f856c4ec-63c8-406f-b16e-a08876ae1170`, `page_count=32`, `chunk_count=53`, `active_ingestion_run_id: 33bca3e7-3b85-4643-904b-bb4f91235d0e`, 53 matching Qdrant points). `phase3_holdout_blind.json` was never accessed.

| Step / Scenario | Result | Observed Evidence |
|---|---|---|
| **Connectivity (`test_connections.py`)** | **Passed** (`2 passed`) | PostgreSQL and Qdrant (`localhost:6333`, no `NO_PROXY`) both connected. |
| **Index Verification (Step 3)** | **Passed** | PostgreSQL `chunk_count=53` matched Qdrant `document_chunks` count `53` (`768`-d Cosine). |
| **Happy Path (Step 4: `T01`, `T03`, `T07`)** | **Passed** (`3/3`) | Live `POST /api/agent/query` returned HTTP `200`, `status="answered"`, `attempts_used=1`, valid citations (`6.29s–6.58s`). |
| **Controlled Retry (Step 5A)** | **Passed** | Real `MainAgent` + real `PlannerComponent` + real `FullRAGTool`/`RAGQueryService` + controlled attempt-1 stub + real `AnswerEvaluator` on attempt 2: verified `CALL_RAG` → `REWRITE_AND_RETRY` → 2nd RAG call with `suggested_query` → `ABSTAIN` (safe abstention when eval 2 abstained against broad `original_question`); duplicate-query `ABSTAIN` also verified. |
| **Real Evaluator Retries (Steps 5B, 5C)** | **Acceptance Passed; Natural Retry Not Triggered** | `T24`, `T08`, `T19`, `T20` all retrieved complete evidence on attempt 1 (`completeness_score=5`), so real `AnswerEvaluator` rightly returned `needs_retry=False` and `PlannerComponent` selected `ACCEPT_RESULT`. Natural `needs_retry=True` was **not** demonstrated in live tests. |
| **OOS Abstention (Step 6, Scenario 10)** | **Passed** | Live `POST /api/agent/query` on out-of-scope question returned HTTP `200`, `status="abstained"`, `used_fallback=True`, `citations=[]`, `FALLBACK_ANSWER` (`6.58s`). |
| **OpenAPI & `422` Validation (Step 6, Scenarios 1–2)** | **Passed** | `/api/agent/query` and `/api/chat/query` present in `/openapi.json`; whitespace-only payload returned HTTP `422`. |
| **Fault Injection (Step 6, Scenario 11)** | **Passed** | `TestClient` with `QdrantServiceError` returned HTTP `200`, `status="abstained"`, `used_fallback=True`, secrets redacted. |
| **`/api/chat/query` Compatibility (Step 6, Scenario 12)** | **Passed** | Live `POST /api/chat/query` returned HTTP `200` with exact 5 `ChatQueryResponse` fields (`used_fallback=False`, `5` chunks, `2` citations, `4.54s`). |

---

## 6. Full Backend Unit Test Regression

- Command: `cd backend; .\.venv\Scripts\python.exe -m pytest tests/unit -q`
- Result: **192 passed, 0 failed, 0 skipped** (in `7.58s`).

---

## 7. Known Limitations & Deployment Considerations

1. **Natural Retry Not Demonstrated Live:** Controlled retry orchestration (Step 5A) and Rule 7 unit tests (`test_18`–`test_20`) passed, and real Evaluator acceptance passed (Steps 5B–5C), but natural `needs_retry=True` was not triggered on Lecture 3 because attempt 1 already retrieved sufficient evidence.
2. **Unauthenticated Endpoints:** `POST /api/agent/query`, `POST /api/chat/query`, and `/api/admin/documents/*` are unauthenticated in local development and require authentication/authorization before public deployment.
3. **Frontend Integration Pending:** Frontend `UserChat` still targets `/api/chat/query`; connecting the UI to `/api/agent/query` is a separate future step.

---

## 8. Related Phase 4.6 Documents

- [PHASE_4_6_DESIGN.md](file:///d:/EDUCATION/SLIIT/project/RAG_System/docs/PHASE_4_6_DESIGN.md)
- [PHASE_4_6_STEP_1_README.md](file:///d:/EDUCATION/SLIIT/project/RAG_System/docs/PHASE_4_6_STEP_1_README.md)
- [PHASE_4_6_STEP_2_README.md](file:///d:/EDUCATION/SLIIT/project/RAG_System/docs/PHASE_4_6_STEP_2_README.md)
- [PHASE_4_6_INTEGRATION_TEST_PLAN.md](file:///d:/EDUCATION/SLIIT/project/RAG_System/docs/PHASE_4_6_INTEGRATION_TEST_PLAN.md)
- [PHASE_4_6_UPLOAD_WORKFLOW_AUDIT.md](file:///d:/EDUCATION/SLIIT/project/RAG_System/docs/PHASE_4_6_UPLOAD_WORKFLOW_AUDIT.md)
- [PHASE_4_6_QDRANT_PROXY_ROOT_CAUSE_AUDIT.md](file:///d:/EDUCATION/SLIIT/project/RAG_System/docs/PHASE_4_6_QDRANT_PROXY_ROOT_CAUSE_AUDIT.md)
- [PHASE_4_6_QDRANT_PROXY_FIX_README.md](file:///d:/EDUCATION/SLIIT/project/RAG_System/docs/PHASE_4_6_QDRANT_PROXY_FIX_README.md)
- [PHASE_4_6_STEP_3_INDEX_VERIFICATION_README.md](file:///d:/EDUCATION/SLIIT/project/RAG_System/docs/PHASE_4_6_STEP_3_INDEX_VERIFICATION_README.md)
- [PHASE_4_6_STEP_4_HAPPY_PATH_README.md](file:///d:/EDUCATION/SLIIT/project/RAG_System/docs/PHASE_4_6_STEP_4_HAPPY_PATH_README.md)
