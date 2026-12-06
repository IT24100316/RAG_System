# Phase 4.6 – Step 1: Single Main Agent Implementation

**Project:** Advanced Agentic Text-based RAG System  
**Phase Status:** Step 1 Completed (Main Agent Orchestration & Unit Tests Verified; Agent API Not Yet Implemented)  
**Design Reference:** [PHASE_4_6_DESIGN.md](file:///d:/EDUCATION/SLIIT/project/RAG_System/docs/PHASE_4_6_DESIGN.md)

---

## 1. Main Agent Architecture

`MainAgent`, `MainAgentResult`, and `MainAgentStatus` are implemented in [main_agent.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/agents/main_agent.py) and exported via [__init__.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/agents/__init__.py).

- **Dependency Injection:** `MainAgent.__init__()` accepts optional `query_understanding` (`QueryUnderstandingComponent`), `planner` (`PlannerComponent`), `rag_tool` (`FullRAGTool`), `evaluator` (`AnswerEvaluator`), and `settings` (`Settings`).
- **No Additional LLM / Agent:** `MainAgent` is a deterministic Python orchestrator; it does not call Gemini directly, create a second retrieval pipeline, or duplicate Planner/Evaluator logic.
- **Session Ownership:** `MainAgent.run(db: Session, question: str)` passes `db` to `FullRAGTool.run()` and leaves SQLAlchemy session lifecycle management to the caller.

---

## 2. Orchestration Workflow

1. **Query Understanding:** Calls `self._query_understanding.analyze(question)` and preserves `original_question = qu_res.original_query or raw_question`.
2. **Initial Planning:** Calls `self._planner.plan(qu_res, evaluation=None, attempt_count=0, tried_queries=())`.
3. **Immediate Non-Retrieval Branches:**
   - `RETURN_INVALID` → `MainAgentResult(status="invalid_query", ...)`
   - `ASK_CLARIFICATION` → `MainAgentResult(status="clarification_needed", clarification_question=..., ...)`
   - `ABSTAIN` → `MainAgentResult(status="abstained", answer=FALLBACK_ANSWER, used_fallback=True, ...)`
4. **Retrieval & Evaluation Loop (`CALL_RAG` / `REWRITE_AND_RETRY`):**
   - Enforces defensive loop guard (`iterations >= max_iterations`, `attempt_count >= self._planner.max_attempts`, or empty query).
   - Tracks `attempt_count = decision.attempt_number` and appends `query_candidate` to `tried_queries`.
   - Calls `self._rag_tool.run(db, query_candidate, original_question=original_question)`.
   - Passes exact `FullRAGToolResult` to `self._evaluator.evaluate(last_rag_res)`.
   - Converts evaluation via `last_eval_res.to_evaluation_summary()` and calls `self._planner.plan(...)`.
5. **Terminal Resolution:**
   - `ACCEPT_RESULT` → `MainAgentResult(status="answered", ...)` with `last_rag_res.answer` and `last_rag_res.citations`.
   - `ABSTAIN` (or loop-guard exit) → `MainAgentResult(status="abstained", answer=safe_answer, citations=[], used_fallback=True, ...)`, using `last_rag_res.answer` only when `last_rag_res.success and last_rag_res.used_fallback` is true, and otherwise `FALLBACK_ANSWER`.

---

## 3. Responsibility Boundaries

- **`QueryUnderstandingComponent`:** Intent classification, validity, clarification detection, and conservative rewriting.
- **`PlannerComponent`:** Owns `max_attempts`, `attempt_count`, normalized duplicate-query prevention, and all `PlannerAction` transitions.
- **`FullRAGTool`:** Wraps `RAGQueryService.answer_question(db, query)` directly.
- **`AnswerEvaluator`:** Evaluates `FullRAGToolResult` and produces `EvaluationSummary`.
- **`MainAgent`:** Orchestrates execution and passes data between components without making independent quality or retry decisions.

---

## 4. Error Handling

- Unexpected exceptions from `QueryUnderstandingComponent`, `PlannerComponent`, `FullRAGTool`, or `AnswerEvaluator` are caught in `MainAgent.run()`.
- Error messages are sanitized via `_sanitize_error()` (redacting `GEMINI_API_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, and `QDRANT_API_KEY`).
- Failures return `MainAgentResult(status="error", answer=FALLBACK_ANSWER, citations=[], used_fallback=True, ...)` without exposing stack traces, secrets, or unverified answers.

---

## 5. Files Created and Modified

- **Created:** [main_agent.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/agents/main_agent.py)
- **Modified:** [__init__.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/agents/__init__.py)
- **Created:** [test_main_agent.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/tests/unit/test_main_agent.py)
- **Created:** [PHASE_4_6_STEP_1_README.md](file:///d:/EDUCATION/SLIIT/project/RAG_System/docs/PHASE_4_6_STEP_1_README.md)

Existing `/api/chat/query` routes, schemas, Phase 2/3 services, and frontend files were not modified.

---

## 6. Test Results

- **Main Agent unit tests** (`tests/unit/test_main_agent.py`): **13 passed, 0 failed, 0 skipped** (mocked components; zero live Gemini/Qdrant calls; covering all 15 scenarios including invalid query, clarification, initial success, rewrite, retry, query/original-question preservation, duplicate-query prevention, `max_attempts`, abstention, tool failure, QU/Evaluator unexpected exceptions, terminal actions, and defensive loop protection).
- **Full backend unit test suite** (`tests/unit`): **180 passed, 0 failed, 0 skipped** (all Phase 4.2–4.5 and Phase 2/3 unit tests remain passing).

---

## 7. Limitations & Deviations

- **Limitations:** Unit tests mock component dependencies and do not exercise live Gemini or Qdrant calls; the Agent HTTP endpoint (`POST /api/agent/query`) is not implemented yet (deferred to Phase 4.6 Step 2).
- **Deviations from Design:** None.
