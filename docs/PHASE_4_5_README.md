# Phase 4.5 – Answer Evaluator

**Project:** Advanced Agentic Text-based RAG System  
**Phase Status:** Completed (Standalone Component & Unit Tests Verified)  
**Design Reference:** [PHASE_4_5_EVALUATOR_DESIGN.md](file:///d:/EDUCATION/SLIIT/project/RAG_System/docs/PHASE_4_5_EVALUATOR_DESIGN.md)

---

## 1. Phase 4.5 Overview

Phase 4.5 implements the standalone **Answer Evaluator** component (`AnswerEvaluator` and `AnswerEvaluatorResult`) in [evaluator.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/agents/evaluator.py) and exports its public models from [__init__.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/agents/__init__.py).

It evaluates the structured output (`FullRAGToolResult`) produced by `FullRAGTool` using a hybrid two-stage architecture:
1. **Deterministic Pre-checks** (tool execution error handling, empty-evidence immediate abstention, and inline `[filename, Page X]` citation reference validation).
2. **Structured Gemini Evaluation** (`GEMINI_LLM_MODEL`, `temperature=0.0`, `response_mime_type="application/json"`) for semantic assessment of relevance, groundedness, citation claim support, retrieval sufficiency, completeness, query-rewriting drift, and fallback appropriateness.

The Main Agent is **not** implemented or integrated yet; Phase 4.5 delivers the standalone Evaluator component and its unit tests only.

---

## 2. Objectives

- Assess the quality of answers and retrieved evidence returned by `FullRAGTool` across seven evaluation dimensions.
- Enforce strict deterministic pre-checks before calling Gemini, avoiding unnecessary LLM calls on tool errors or empty retrieval results.
- Perform dual-layer citation validation (deterministic reference matching + semantic claim-support evaluation).
- Enforce the approved initial engineering acceptance policy and fail-safe abstention rules.
- Map evaluation results cleanly into `EvaluationSummary` via `to_evaluation_summary()` for consumption by `PlannerComponent`.

---

## 3. Evaluator Architecture

The Agentic RAG components maintain strict separation of responsibilities:

- **Existing Basic RAG (`RAGQueryService`):** Performs active ingestion run lookup, query embedding, Qdrant dense similarity search, context building, and Gemini answer generation.
- **`FullRAGTool`:** Wraps `RAGQueryService.answer_question(db, query)` and returns `FullRAGToolResult`, including the exact `retrieved_chunks` used to build the LLM context.
- **`AnswerEvaluator`:** Evaluates the `FullRAGToolResult` (answer + retrieved evidence) and produces `AnswerEvaluatorResult`.
  - **Does NOT** call Qdrant, generate embeddings, perform retrieval, or generate/regenerate RAG answers.
  - **Does NOT** own retry counters (`attempt_count`, `max_attempts`) or duplicate-query detection.
- **`PlannerComponent`:** Consumes `EvaluationSummary` and decides whether to `ACCEPT_RESULT`, `REWRITE_AND_RETRY`, `ASK_CLARIFICATION`, `RETURN_INVALID`, or `ABSTAIN`.

---

## 4. Input: `FullRAGToolResult`

`AnswerEvaluator.evaluate(rag_result: FullRAGToolResult)` consumes the structured output defined in [full_rag_tool.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/tools/full_rag_tool.py#L41-L59):

- `original_question`: Primary reference for evaluating **Answer Relevance** and **Answer Completeness**.
- `executed_query`: Compared against `original_question` to detect **query-rewriting drift**.
- `answer`: Generated answer text (or fallback message).
- `retrieved_chunks` (`list[ToolEvidenceChunk]`): Exact chunks (`document_id`, `ingestion_run_id`, `filename`, `page_number`, `chunk_index`, `total_pages`, `text`, `score`) used to build the LLM context.
- `top_score`, `used_fallback`, `success`, `error_type`, `error_message`: Execution and fallback metadata.

---

## 5. `AnswerEvaluator` and `AnswerEvaluatorResult`

Implemented in [evaluator.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/agents/evaluator.py):

- **`AnswerEvaluator`:**
  - Constructor: `__init__(self, settings=None, *, client=None, max_retries=2, base_retry_delay_sec=1.0, sleep_fn=time.sleep)`
  - Supports injectable `client` for mocked unit testing and uses `Settings.GEMINI_LLM_MODEL` with `temperature=0.0`.
  - Main method: `evaluate(rag_result: FullRAGToolResult) -> AnswerEvaluatorResult`.
- **`AnswerEvaluatorResult` (`BaseModel`):**
  - Core decision fields: `overall_status` (`"satisfactory" | "retry" | "abstain" | "error"`), `is_satisfactory`, `should_abstain`, `needs_retry`, `suggested_query`, `reason`.
  - Dimension fields: `rewrite_drift_detected`, `answer_relevance_score`, `answer_relevant`, `evidence_relevance_score`, `evidence_relevant`, `groundedness_score`, `unsupported_claims`, `partially_supported_claims`, `citation_support_valid`, `contains_factual_claims`, `mismatched_citation_refs`, `unsupported_citation_claims`, `retrieval_sufficiency` (`"sufficient" | "partial" | "insufficient" | "contradictory" | "empty"`), `contradictions_found`, `completeness_score`, `missing_aspects`, `fallback_correct`.
  - Operational/fail-safe metadata: `used_llm`, `uncertainty`, `evaluation_error`, `model`, `latency_ms`.

---

## 6. Deterministic Pre-checks

Executed inside `AnswerEvaluator.evaluate()` before any Gemini API call:

1. **Tool Execution Errors (`not rag_result.success`):**
   - Makes **0 Gemini calls** (`used_llm=False`).
   - Returns `overall_status="error"`, `is_satisfactory=False`, `should_abstain=True`, `needs_retry=False`, `fallback_correct=False`, `uncertainty=False`.
2. **Empty Evidence (`not rag_result.retrieved_chunks`):**
   - **Immediate Abstention Policy:** Makes **0 Gemini calls** (`used_llm=False`), recommends **no retry** (`needs_retry=False`, `suggested_query=None`), and sets `retrieval_sufficiency="empty"`, `should_abstain=True`, `is_satisfactory=False`, `overall_status="abstain"`.
   - Sets `fallback_correct=True` when `rag_result.used_fallback` is `True`, and `fallback_correct=False` when `rag_result.used_fallback` is `False` (anomalous ungrounded answer without evidence).
3. **Non-Empty Evidence (`len(rag_result.retrieved_chunks) > 0`):**
   - Runs `_validate_inline_citations(rag_result.answer, rag_result.retrieved_chunks)` to deterministically check `[filename, Page X]` tags against `(chunk.filename.strip().lower(), chunk.page_number)` pairs.
   - Proceeds to Stage 2 Structured Gemini Evaluation. When `used_fallback=True` despite non-empty chunks, Gemini inspects `retrieved_chunks` against `original_question` to decide whether chunks genuinely lacked the answer (`fallback_correct=True`, `should_abstain=True`) or missed due to phrasing (`needs_retry=True` with a distinct `suggested_query`).

---

## 7. Gemini Structured Evaluation

When `retrieved_chunks` is non-empty:

- Uses `google.genai.Client` configured with `GEMINI_API_KEY` (or an injected test client), `model=cfg.GEMINI_LLM_MODEL`, `temperature=0.0`, and `response_mime_type="application/json"`.
- Retries transient errors (`408, 429, 500, 502, 503, 504`, `TimeoutError`, `ConnectionError`, or transient error messages) up to `max_retries` times with exponential backoff (`base_retry_delay_sec * (2 ** attempt)`).
- Sanitizes all logged and returned error strings via `_sanitize_error()` to redact `GEMINI_API_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, and `QDRANT_API_KEY`.
- Strictly validates all required JSON fields, types, `1–5` integer score bounds (excluding booleans), `retrieval_sufficiency` enum values, and internal consistency invariants.

---

## 8. Seven Evaluation Dimensions

1. **Answer Relevance (`1–5`, `answer_relevant`):** Assessed against `original_question`, plus `rewrite_drift_detected` comparing `executed_query` to `original_question`.
2. **Evidence Relevance (`1–5`, `evidence_relevant`):** Assessed using `retrieved_chunks` and `top_score` context.
3. **Groundedness (`1–5`, `unsupported_claims`, `partially_supported_claims`):** Checks every factual claim in `answer` strictly against `retrieved_chunks[].text`.
4. **Citation Support (`citation_support_valid`, `mismatched_citation_refs`, `unsupported_citation_claims`):** Combines deterministic reference matching and LLM semantic claim-support verification.
5. **Retrieval Sufficiency (`"sufficient" | "partial" | "insufficient" | "contradictory" | "empty"`, `contradictions_found`):** Deterministic `"empty"` check for zero chunks; LLM assessment for non-empty chunks. Contradictory evidence forces conservative abstention (`should_abstain=True`, `needs_retry=False`).
6. **Answer Completeness (`1–5`, `missing_aspects`):** Assessed against `original_question` and available evidence.
7. **Fallback Correctness (`fallback_correct`):** Deterministic for empty evidence; hybrid for non-empty evidence with `used_fallback=True`.

---

## 9. Citation Reference and Semantic Validation

Citation validation operates in two layers:
1. **Deterministic Reference Validation (`_validate_inline_citations`):** Extracts `[filename, Page X]` inline citations using `_INLINE_CITATION_RE` and checks each against `(chunk.filename.strip().lower(), chunk.page_number)` in `retrieved_chunks`. Unmatched tags are recorded in `mismatched_citation_refs`.
2. **LLM Semantic Claim Support:** Evaluates whether the cited chunks actually support the associated claims (`citations_support_claims`, `unsupported_citation_claims`).

`citation_support_valid` is `True` **only** when:
- `len(mismatched_citation_refs) == 0`, **and**
- `citations_support_claims is True`, **and**
- `rag_result.used_fallback or not contains_factual_claims or len(valid_citation_refs) > 0`.

This matches the approved design: non-fallback answers require at least one valid citation when factual claims are made (`contains_factual_claims=True`), while non-fallback answers without factual claims (`contains_factual_claims=False`) and fallback answers (`used_fallback=True`) are not penalized solely for omitting citations, though any citations that are present must still pass reference and semantic validation.

---

## 10. Initial Acceptance Policy

`AnswerEvaluator` deterministically computes `is_satisfactory = True` (`overall_status = "satisfactory"`) **only** when all approved rules hold:

- `rag_result.success is True` and `not rag_result.used_fallback`
- `not rewrite_drift_detected`
- `groundedness_score >= 4` and `len(unsupported_claims) == 0`
- `answer_relevance_score >= 4` and `answer_relevant is True`
- `evidence_relevance_score >= 3` and `evidence_relevant is True`
- `citation_support_valid is True`
- `retrieval_sufficiency in {"sufficient", "partial"}` and `not contradictions_found`
- `completeness_score >= 3`

If `contradictions_found` is `True` or `retrieval_sufficiency == "contradictory"`, the Evaluator sets `is_satisfactory=False`, `should_abstain=True`, `needs_retry=False`, and `overall_status="abstain"`.

---

## 11. Fail-safe Behaviour

`AnswerEvaluator` never marks an answer as satisfactory when evaluation itself fails. On missing `GEMINI_API_KEY`, Gemini API/timeout failure after retries, empty response, malformed JSON, missing required fields, out-of-range scores (`< 1` or `> 5` or boolean), or inconsistent LLM outputs:

- `overall_status = "error"`
- `is_satisfactory = False`
- `should_abstain = True`
- `needs_retry = False`
- `suggested_query = None`
- `uncertainty = True`
- `used_llm = True` (when Gemini invocation was attempted; `False` when `GEMINI_API_KEY` was missing)
- `evaluation_error` populated with a secret-redacted message

---

## 12. Planner Integration through `to_evaluation_summary()`

`AnswerEvaluatorResult.to_evaluation_summary()` returns an `EvaluationSummary` instance ([planner.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/agents/planner.py#L17-L24)) with:

- `is_satisfactory=self.is_satisfactory`
- `should_abstain=self.should_abstain`
- `needs_retry=self.needs_retry`
- `suggested_query=self.suggested_query`
- `reason=self.reason`

`PlannerComponent.plan()` consumes `EvaluationSummary` to select `ACCEPT_RESULT`, `REWRITE_AND_RETRY`, or `ABSTAIN`.

---

## 13. Retry Responsibility Separation

- `AnswerEvaluator` does **not** accept `attempt_count`, `max_attempts`, `can_retry`, or `tried_queries`.
- When evidence is non-empty and a distinct reformulation may help, `AnswerEvaluator` may return `needs_retry=True` with a `suggested_query`.
- `PlannerComponent` independently enforces `max_attempts` (default `2`) and normalized duplicate-query detection against `tried_queries`, overriding `needs_retry=True` to `ABSTAIN` when the retry budget is exhausted or `suggested_query` duplicates an already-tried query.

---

## 14. Unit Testing and Test Results

Unit tests in [test_answer_evaluator_agent.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/tests/unit/test_answer_evaluator_agent.py) mock all Gemini calls and make zero Qdrant or network calls, covering all 12 design scenarios:

1. Satisfactory grounded, cited answer → `is_satisfactory=True` → `ACCEPT_RESULT`.
2. Empty evidence + `used_fallback=True` → immediate abstention, `fallback_correct=True`, `0` Gemini calls.
3. Empty evidence + `used_fallback=False` → immediate abstention, `fallback_correct=False`, `0` Gemini calls.
4. Non-empty evidence + `used_fallback=True` → retry with `suggested_query` or abstain with `fallback_correct=True`.
5. Matching citation reference with LLM-flagged unsupported claim → `citation_support_valid=False`, `is_satisfactory=False`.
6. Mismatched inline citation reference → caught deterministically in `mismatched_citation_refs`, `citation_support_valid=False`.
7. Unsupported claims, partially grounded, incomplete, or irrelevant answers → `is_satisfactory=False`.
8. Contradictory evidence → `contradictions_found=True`, `should_abstain=True`, `needs_retry=False`.
9. Query-rewriting drift (`rewrite_drift_detected=True`) → `is_satisfactory=False`.
10. Tool execution error (`success=False`) → `0` Gemini calls, `should_abstain=True`.
11. Malformed JSON, missing fields, invalid scores (`0`, `6`), inconsistent LLM JSON, and Gemini timeout/API failure with secret redaction → `uncertainty=True`, `is_satisfactory=False`, `should_abstain=True`.
12. `to_evaluation_summary()` end-to-end integration with `PlannerComponent` enforcing `max_attempts` and duplicate-query prevention.
13. Factual-claim citation validation cases: non-fallback factual answer without citation fails; non-fallback non-factual answer without citations passes citation validation; non-fallback non-factual answer with valid citations passes; mismatched citation fails even when `contains_factual_claims=False`; missing/malformed `contains_factual_claims` triggers fail-safe abstention.

**Test Results Reported After Implementation:**
- **Evaluator unit tests** (`tests/unit/test_answer_evaluator_agent.py`): **17 passed, 0 failed, 0 skipped**.
- **Full backend unit test suite** (`tests/unit`): **167 passed, 0 failed, 0 skipped**.

---

## 15. Files Created and Modified

- **Created:** [evaluator.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/agents/evaluator.py)
- **Modified:** [__init__.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/agents/__init__.py)
- **Created:** [test_answer_evaluator_agent.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/tests/unit/test_answer_evaluator_agent.py)
- **Created (this documentation task):** [PHASE_4_5_README.md](file:///d:/EDUCATION/SLIIT/project/RAG_System/docs/PHASE_4_5_README.md)

---

## 16. Limitations

- Gemini structured evaluation is heuristic and LLM-based rather than deterministic.
- Unit tests use mocked Gemini responses and do not measure live LLM evaluation accuracy.
- `FullRAGToolResult` does not expose an explicit `fallback_reason` enum.
- When `used_fallback=True` occurs with non-empty `retrieved_chunks`, fallback appropriateness is assessed by the Evaluator LLM against `original_question` and `retrieved_chunks`.

---

## 17. Phase 4.5 Completion Summary

Phase 4.5 is complete: `AnswerEvaluator` and `AnswerEvaluatorResult` are implemented in `backend/app/agents/evaluator.py`, exported via `backend/app/agents/__init__.py`, verified by 17 unit tests (167 total backend unit tests passing), and documented in `docs/PHASE_4_5_README.md`.

---

## 18. Next Phase

**Phase 4.6 – Single Main Agent & Agent API Integration** (orchestrating `QueryUnderstandingComponent`, `PlannerComponent`, `FullRAGTool`, and `AnswerEvaluator` into the end-to-end Agent workflow). Not started yet.
