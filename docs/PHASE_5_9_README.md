# Phase 5.9 — AnswerEvaluator Review & Improvement

**Project:** Advanced Agentic Text-based RAG System
**Branch:** `dev`
**Phase Status:** Completed
**Last Updated:** 2026-12-08

---

## A. Phase Objective

In multi-turn conversations, `QueryUnderstandingComponent` (Phase 5.7) resolves context-dependent user follow-ups (such as `"Can you explain the second one?"` or `"What are its types?"`) into standalone queries (`executed_query`). Phase 5.9 audited and updated [`AnswerEvaluator`](../backend/python-ai/app/agents/evaluator.py) so it evaluates answer relevance and completeness against the resolved `executed_query` without falsely flagging valid context resolution as rewrite drift.

---

## B. Phase 5.9.1 — Read-Only Audit

Audited [`evaluator.py`](../backend/python-ai/app/agents/evaluator.py), [`main_agent.py`](../backend/python-ai/app/agents/main_agent.py), and [`planner.py`](../backend/python-ai/app/agents/planner.py):
- **Hybrid Architecture:** Combines deterministic pre-checks with structured Gemini JSON evaluation (`temperature=0.0`, `response_mime_type="application/json"`, transient retry with exponential backoff, and secret sanitization).
- **Deterministic Pre-Checks:**
  - *Pre-check A:* Tool execution failure (`not rag_result.success`) immediately returns `overall_status="error"`, `should_abstain=True`, `needs_retry=False` (0 Gemini calls).
  - *Pre-check B:* Empty `retrieved_chunks` immediately returns `overall_status="abstain"`, `should_abstain=True`, `needs_retry=False`, `retrieval_sufficiency="empty"` (0 Gemini calls).
  - *Pre-check C:* `_validate_inline_citations` deterministically separates `[filename, Page X]` references into `valid_citation_refs` and `mismatched_citation_refs`.
- **Evidence Grounding & Retry Behavior:** Enforces strict `retrieved_chunks` grounding, blocks acceptance on contradictions (`overall_status="abstain"`, `needs_retry=False`), and feeds `EvaluationSummary` into `PlannerComponent.plan()` for bounded (`max_attempts=2`), deduplicated retries.
- **Identified Multi-Turn Limitation:** Previously, `_EVALUATOR_SYSTEM_INSTRUCTION` evaluated relevance, completeness, and rewrite drift strictly against `original_question`, creating a false-drift risk whenever `QueryUnderstandingComponent` expanded a pronoun/ordinal follow-up into a standalone `executed_query`.

---

## C. Phase 5.9.2 — Implementation

**Architectural Decision:** Keep `AnswerEvaluator` decoupled from conversation history — do **not** add a `conversation_context` parameter. Because `QueryUnderstandingComponent` already resolves follow-up intent into `executed_query`, `AnswerEvaluator` uses `FullRAGToolResult.executed_query` as the authoritative resolved user intent while retaining `original_question` for traceability.

- **Updated [`_EVALUATOR_SYSTEM_INSTRUCTION`](../backend/python-ai/app/agents/evaluator.py#L42-L73):**
  - **Rule 1:** Evaluate `answer_relevance_score`, `answer_relevant`, `completeness_score`, and `missing_aspects` primarily against `executed_query`.
  - **Rule 2:** Flag `rewrite_drift_detected=True` **only** when `executed_query` contradicts or changes a self-contained, unambiguous `original_question` (e.g., `"How does PCA reduce dimensionality?"` -> `"How does LDA classify data?"`). Do **not** flag context-dependent follow-ups (`"What are its types?"`, `"Can you explain the second one?"`) whose standalone wording differs in `executed_query`.
- **Preserved Components:** `MainAgent`, `PlannerComponent`, `FullRAGTool`, `QueryUnderstandingComponent`, `FullRAGToolResult`, `AnswerEvaluatorResult`, and `AnswerEvaluator.evaluate(rag_result)` signatures were **not** modified.

---

## D. Evidence-Grounding Guarantees

- `retrieved_chunks` (retrieved PDF chunks) remains the **exclusive** source for factual grounding (`groundedness_score`, `unsupported_claims`, contradictions) and deterministic `[filename, Page X]` citation validation.
- Neither `original_question` nor prior conversation history is used as factual evidence.
- Empty-evidence abstention, tool-error handling, and fail-safe JSON validation remain intact.

---

## E. Tests & Verification

Added `test_21_multi_turn_resolved_executed_query_accepted_without_false_drift` and `test_22_resolved_executed_query_still_enforces_pdf_grounding_and_citation_validation` in [`test_answer_evaluator_agent.py`](../backend/python-ai/tests/unit/test_answer_evaluator_agent.py).

| Check | Command | Verified Result |
| :--- | :--- | :--- |
| Focused `AnswerEvaluator` tests | `pytest tests\unit\test_answer_evaluator_agent.py tests\unit\test_answer_evaluator.py` | **33 passed (33)** (`22` + `11`) |
| Full Python unit suite | `pytest tests\unit` | **221 passed (221)** |
| Git patch check | `git diff --check` | **Passed** (exit code 0) |

---

## F. Known Limitation

Because `AnswerEvaluator` intentionally does not receive conversation history, it cannot independently verify whether `QueryUnderstandingComponent` resolved a context-dependent pronoun or ordinal (e.g., `"the second one"`) to the correct prior-turn referent. It trusts `executed_query` as the resolved intent for context-dependent follow-ups while still detecting rewrite drift on self-contained `original_question`s.

---

## G. Completion Status & Next Step

Phase 5.9 is **COMPLETED**. The next planned phase is **Phase 5.10 — Summary Memory Generation**.
