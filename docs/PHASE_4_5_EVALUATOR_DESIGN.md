# Phase 4.5 – Answer Evaluator Audit & Design

**Project:** Advanced Agentic Text-based RAG System  
**Phase Status:** Step 1 – Read-Only Audit & Refined Design (Not Yet Implemented)  
**Last Updated:** 2026-12-06

---

## 1. Existing Contracts Discovered (Verified in Source Code)

1. **`PlannerComponent` & `EvaluationSummary` ([planner.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/agents/planner.py#L14-L163)):**
   - `EvaluationSummary` (`BaseModel`): `is_satisfactory`, `should_abstain`, `needs_retry`, `suggested_query`, `reason`.
   - `PlannerComponent` owns `attempt_count`, `max_attempts` (`default=2`), normalized duplicate-query detection against `tried_queries`, and `should_abstain` → `is_satisfactory` → `needs_retry` → `ABSTAIN` precedence.
   - `ASK_CLARIFICATION` is only used during initial planning (`evaluation=None`).
2. **`FullRAGToolResult` & `ToolEvidenceChunk` ([full_rag_tool.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/tools/full_rag_tool.py#L14-L55)):**
   - `FullRAGToolResult`: `original_question`, `executed_query`, `answer`, `citations: list[ToolCitation]`, `retrieved_chunks: list[ToolEvidenceChunk]`, `citation_count`, `similarity_scores`, `top_score`, `used_fallback`, `retrieved_chunks_count`, `model`, `temperature`, `success`, `error_type`, `error_message`, `latency_ms`.
   - `ToolEvidenceChunk`: `document_id`, `ingestion_run_id`, `filename`, `page_number`, `chunk_index`, `total_pages`, `text`, `score`.
3. **Actual Fallback Origins ([rag_query_service.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/services/rag_query_service.py#L155-L203), [llm_service.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/services/llm_service.py#L158-L164)):**
   - **Empty Knowledge Base:** `active_runs` is empty → `used_fallback=True`, `retrieved_chunks=[]`, `answer == EMPTY_KB_FALLBACK`.
   - **Empty Retrieval:** `search_similar_chunks()` returns `[]` → `used_fallback=True`, `retrieved_chunks=[]`, `answer == FALLBACK_ANSWER`.
   - **LLM Fallback After Successful Retrieval:** `retrieved_chunks` is non-empty, `LLMService.generate_answer()` succeeds, and `FALLBACK_ANSWER.lower() in answer_text.lower()` → `used_fallback=True`, `retrieved_chunks` preserved.
   - **LLM/Qdrant/Embedding Exception:** Caught by `FullRAGTool.run()` → `success=False`, `used_fallback=False`, `retrieved_chunks=[]`, `error_type` & sanitized `error_message` populated.
   - *Limitation:* `RAGQueryResult` does not carry an explicit `fallback_reason` enum, though `success`, `len(retrieved_chunks)`, and `answer == EMPTY_KB_FALLBACK` vs. `FALLBACK_ANSWER` distinguish these cases cleanly today.

---

## 2. Proposed Evaluator Architecture & Clean Separation of Concerns

- **Location:** `backend/app/agents/evaluator.py` (exported via `backend/app/agents/__init__.py`).
- **Inputs:** `AnswerEvaluator.evaluate(rag_result: FullRAGToolResult) -> AnswerEvaluatorResult` — **no `can_retry` parameter**.
- **Responsibility Boundary:**
  - **Evaluator** assesses answer/evidence quality and returns `is_satisfactory`, `should_abstain`, `needs_retry`, `suggested_query`, and `reason`.
  - **Planner** alone owns `attempt_count`, `max_attempts`, duplicate-query detection, and whether a retry actually occurs.
  - **Evaluator** never calls Qdrant, embeddings, or answer generation, and requires **zero** changes to `RAGQueryService`, `FullRAGTool`, or `PlannerComponent`.

---

## 3. Deterministic Pre-Checks & Empty-Evidence Policy (`0` Gemini Calls)

1. **Tool Execution Error (`not rag_result.success`):**
   - `overall_status = "error"`, `is_satisfactory = False`, `should_abstain = True`, `needs_retry = False`, `fallback_correct = False`, `used_llm = False`.
2. **Empty Evidence (`len(rag_result.retrieved_chunks) == 0`):**
   - **Immediate Abstention Policy:** Do **not** call Gemini, do **not** trigger another retrieval, and do **not** recommend a retry.
   - Set `retrieval_sufficiency = "empty"`, `should_abstain = True`, `needs_retry = False`, `used_llm = False`.
   - Set `fallback_correct = True` if `rag_result.used_fallback` is `True` (expected empty KB / Phase 3 `cos < 0.60` OOS rejection); set `fallback_correct = False` if `used_fallback` is `False` (anomalous ungrounded answer with zero chunks).
   - *Rationale:* This policy preserves the existing Phase 3 retrieval configuration and ensures that queries returning no evidence are not answered without supporting evidence. It does not claim to guarantee 100% OOS rejection for all future queries. It also avoids unnecessary Gemini evaluation calls when no evidence is available.
3. **Non-Empty Evidence (`len(rag_result.retrieved_chunks) > 0`):**
   - Run **Deterministic Citation Reference Validation** (`_INLINE_CITATION_RE` against `{(ch.filename.lower(), ch.page_number) for ch in retrieved_chunks}`), then invoke **Stage 2 Structured Gemini Evaluation** (`gemini-3.5-flash-lite`, `temperature = 0.0`, `response_mime_type="application/json"`).
   - If `rag_result.used_fallback` is `True` despite non-empty chunks, do **not** assume retrieval failed or that LLM errored—have Stage 2 inspect `retrieved_chunks` against `original_question` to decide whether chunks genuinely lacked the answer (`fallback_correct=True`, `should_abstain=True`) or missed due to phrasing (`needs_retry=True` with a distinct `suggested_query`).

---

## 4. Evaluation Dimensions & Dual-Layer Citation Validation

### Query Anchoring
- **`original_question`** is the **primary reference** for **Answer Relevance** and **Answer Completeness**.
- **`executed_query`** is inspected to understand retrieval intent and detect **query-rewriting drift** (`rewrite_drift_detected: bool` — a rewritten query must never silently change the user's original question meaning).

### Dual-Layer Citation Validation
1. **Deterministic Citation Reference Validation:** Checks `[filename, Page X]` tags in `answer` against `(filename, page_number)` pairs in `retrieved_chunks`, recording `valid_citation_refs` and `mismatched_citation_refs`. *Does not claim a matching reference proves semantic support.*
2. **LLM Citation Claim Support:** Evaluates whether the cited chunks actually support the associated factual claims (`citations_support_claims: bool`, `unsupported_citation_claims: list[str]`).
- **Combined Citation Result (`citation_support_valid`):** `True` only when `mismatched_citation_refs == []` **and** `citations_support_claims is True` (and for non-fallback answers, at least one valid citation is present when factual claims are made).

### Seven Evaluation Dimensions
1. **Answer Relevance (`1–5`, `answer_relevant: bool`)** — LLM check against `original_question` (and `executed_query` drift check).
2. **Evidence Relevance (`1–5`, `evidence_relevant: bool`)** — Deterministic `top_score` context + LLM check of `retrieved_chunks`.
3. **Groundedness (`1–5`, `unsupported_claims`, `partially_supported_claims`)** — LLM check against `retrieved_chunks[].text`.
4. **Citation Support (`citation_support_valid`, `mismatched_citation_refs`, `unsupported_citation_claims`)** — Deterministic reference match + LLM claim support.
5. **Retrieval Sufficiency (`"sufficient" | "partial" | "insufficient" | "contradictory" | "empty"`, `contradictions_found: bool`)** — Deterministic empty check + LLM sufficiency check. *(Contradictory evidence is handled conservatively: `should_abstain=True`, never assuming rewriting resolves genuine source contradictions.)*
6. **Answer Completeness (`1–5`, `missing_aspects: list[str]`)** — LLM check against `original_question` and available chunks.
7. **Fallback Correctness (`fallback_correct: bool`)** — Deterministic for empty evidence; hybrid for non-empty evidence with `used_fallback=True`.

---

## 5. `1–5` Score Definitions & Initial Acceptance Policy

### `1–5` Rubric Definitions
- **5 (Excellent):** Fully satisfies the criterion with zero defects (e.g., directly answers `original_question`; every claim fully grounded; all key aspects covered).
- **4 (Good):** Strong overall with only minor non-material wording/detail gaps; no factual errors or unsupported claims.
- **3 (Partial / Borderline):** Addresses part of the question or evidence, with noticeable omissions or minor grounding ambiguity.
- **2 (Poor):** Mostly off-target, incomplete, or weakly grounded with material unsupported details.
- **1 (Unacceptable):** Completely irrelevant, fabricated/contradicts evidence, or ungrounded.

### Initial Engineering Acceptance Rules (`is_satisfactory = True` → `ACCEPT_RESULT`)
*(Initial engineering policy, not validated model performance metrics; never tuned on Phase 3.6 Holdout.)*
- `rag_result.success is True` and `not rag_result.used_fallback`
- `not rewrite_drift_detected`
- `groundedness_score >= 4` and `unsupported_claims == []` *(ensures factual accuracy & zero fabricated claims)*
- `answer_relevance_score >= 4` and `answer_relevant is True` *(ensures alignment with `original_question`)*
- `evidence_relevance_score >= 3` and `evidence_relevant is True`
- `citation_support_valid is True` *(no mismatched refs and claims supported)*
- `retrieval_sufficiency in {"sufficient", "partial"}` and `not contradictions_found`
- `completeness_score >= 3` *(tolerates minor omissions while catching major gaps)*

---

## 6. Fail-Safe Evaluation Behaviour (Conservative)

**Rule:** The Evaluator must **never** mark an answer as `is_satisfactory=True` when evaluation itself fails.
- Triggers: malformed Gemini JSON, Gemini timeout/API failure after retries, missing required JSON fields, out-of-range scores (`< 1` or `> 5`), or inconsistent outputs (e.g., `is_satisfactory=True` alongside non-empty `unsupported_claims`).
- Behaviour:
  - Log sanitized error (redacting `GEMINI_API_KEY`).
  - Set `uncertainty = True`, `evaluation_error = <sanitized message>`, `overall_status = "error"`, `is_satisfactory = False`, `needs_retry = False`, `should_abstain = True` (conservative safe abstention).

---

## 7. Proposed Output Schema (`AnswerEvaluatorResult`) & Planner Bridge

- **Fields:** `overall_status`, `is_satisfactory`, `should_abstain`, `needs_retry`, `suggested_query`, `reason`, `rewrite_drift_detected`, `answer_relevance_score`, `answer_relevant`, `evidence_relevance_score`, `evidence_relevant`, `groundedness_score`, `unsupported_claims`, `partially_supported_claims`, `citation_support_valid`, `mismatched_citation_refs`, `unsupported_citation_claims`, `retrieval_sufficiency`, `contradictions_found`, `completeness_score`, `missing_aspects`, `fallback_correct`, `used_llm`, `uncertainty`, `evaluation_error`, `model`, `latency_ms`.
- **Bridge:** `to_evaluation_summary() -> EvaluationSummary` maps directly into `PlannerComponent`'s existing `EvaluationSummary` (`is_satisfactory`, `should_abstain`, `needs_retry`, `suggested_query`, `reason`).

---

## 8. Updated Testing Plan (`backend/tests/unit/test_answer_evaluator_agent.py`)
1. Relevant, complete, grounded, properly cited answer → `is_satisfactory=True` → `ACCEPT_RESULT`.
2. Empty evidence + `used_fallback=True` → **immediate abstention** (`should_abstain=True`, `retrieval_sufficiency="empty"`, `fallback_correct=True`, **`0` Gemini calls**).
3. Empty evidence + `used_fallback=False` (anomalous) → `fallback_correct=False`, `should_abstain=True`, `0` Gemini calls.
4. Non-empty evidence + `used_fallback=True` → LLM assesses whether to retry (`needs_retry=True`, distinct `suggested_query`) or abstain (`fallback_correct=True`, `should_abstain=True`).
5. Citation reference matches `(filename, page_number)` deterministically, **but** LLM flags semantic claim support failure → `citation_support_valid=False`, `is_satisfactory=False`.
6. Mismatched inline citation reference → caught deterministically in `mismatched_citation_refs`, `citation_support_valid=False`.
7. Unsupported claims / partially grounded / incomplete / irrelevant answers → `is_satisfactory=False`.
8. Contradictory evidence → `contradictions_found=True`, `should_abstain=True` (no blind rewrite retry).
9. Query rewriting drift (`rewrite_drift_detected=True`) → blocks acceptance (`is_satisfactory=False`).
10. Tool error (`success=False`) → `0` Gemini calls, `should_abstain=True`.
11. Malformed JSON, missing fields, invalid score ranges (`0` or `6`), and Gemini timeout/API failure (with key redaction) → `uncertainty=True`, `is_satisfactory=False`, `should_abstain=True` (never accepts on evaluator failure).
12. End-to-end `AnswerEvaluatorResult.to_evaluation_summary()` → `PlannerComponent` independently enforcing `max_attempts` and duplicate-query prevention.

---

## 9. Unresolved Limitations & Confirmation
- **Limitations:** Gemini structured evaluation is non-deterministic/heuristic; `RAGQueryResult` does not expose an explicit `fallback_reason` enum (inferred via `success`, `len(retrieved_chunks)`, and `EMPTY_KB_FALLBACK` vs. `FALLBACK_ANSWER`).
- **Confirmation:** Only `docs/PHASE_4_5_EVALUATOR_DESIGN.md` was updated; zero Python files, tests, configs, or dependencies were created or modified.
