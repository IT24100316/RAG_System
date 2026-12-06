# Phase 4.3 – Planner Component

**Project:** Advanced Agentic Text-based RAG System  
**Phase Status:** Completed (Step 3 of Phase 4 – Agentic RAG Implementation)  
**Last Updated:** 2026-12-06

---

## 1. Phase 4.3 Objective & Planner Responsibilities

**Phase 4.3** implements the internal **Planner** component (`PlannerComponent`) inside `backend/app/agents/planner.py`. The Planner decides the Main Agent's next action based on `QueryUnderstandingResult` (from Phase 4.2) and, after a RAG Tool call, `EvaluationSummary` (from the future Answer Evaluator).

- **Responsibilities:**
  1. Validate initial query readiness (`RETURN_INVALID`, `ASK_CLARIFICATION`, or `CALL_RAG`).
  2. Decide post-RAG next steps (`ACCEPT_RESULT`, `REWRITE_AND_RETRY`, or `ABSTAIN`).
  3. Enforce retry budgets (`max_attempts`) and prevent duplicate retry queries.
  4. Never perform embeddings, vector search, LLM generation, or Query Understanding.

---

## 2. Architecture: Deterministic Python Logic (`0` Gemini Calls)

`PlannerComponent` uses **100% deterministic Python rule logic** with **zero Gemini API calls**:
- Natural-language understanding (`intent`, `needs_rewrite`, `clarification_needed`, `is_valid`) is already handled by `QueryUnderstandingComponent` (Phase 4.2), and answer sufficiency will be handled by the future Evaluator.
- Keeping the Planner deterministic avoids duplicating Query Understanding, ensures `<1 ms` predictable routing, simplifies unit testing, and conserves Gemini Free Tier `15` RPM quota.

---

## 3. Data Models ([planner.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/agents/planner.py))

### `PlannerAction`
`Literal["CALL_RAG", "ASK_CLARIFICATION", "RETURN_INVALID", "REWRITE_AND_RETRY", "ACCEPT_RESULT", "ABSTAIN"]`

### `EvaluationSummary` *(Decoupled Future Evaluator Contract)*
| Field | Type | Default | Description |
|---|---|---|---|
| `is_satisfactory` | `bool` | `False` | Whether the retrieved/generated RAG answer is sufficient |
| `should_abstain` | `bool` | `False` | Whether the Agent should abstain (OOS / no evidence) |
| `needs_retry` | `bool` | `False` | Whether a rewritten-query retry is requested |
| `suggested_query` | `Optional[str]` | `None` | Candidate rewritten query for retry |
| `reason` | `Optional[str]` | `None` | Explanation from the Evaluator |

### `PlannerDecision`
| Field | Type | Description |
|---|---|---|
| `action` | `PlannerAction` | Next action for the Main Agent |
| `query_to_use` | `Optional[str]` | Non-empty query for `CALL_RAG` / `REWRITE_AND_RETRY`; `None` otherwise |
| `reason` | `str` | Human-readable decision rationale |
| `attempt_number` | `int` | Target attempt number (`attempt_count + 1` on `CALL_RAG`/`REWRITE_AND_RETRY`, else `attempt_count`) |
| `max_attempts` | `int` | Configured maximum Full RAG Tool calls (`default = 2`) |
| `can_retry` | `bool` | Whether further retries remain after this decision |
| `clarification_question` | `Optional[str]` | Follow-up question propagated on `ASK_CLARIFICATION` |

---

## 4. `PlannerComponent.plan(...)` Interface

```python
PlannerComponent(max_attempts: int = 2)
```
Validates `max_attempts` is a positive integer (`>= 1`, rejecting booleans).

```python
plan(
    query_understanding: QueryUnderstandingResult,
    *,
    evaluation: Optional[EvaluationSummary] = None,
    attempt_count: int = 0,
    tried_queries: Sequence[str] = (),
) -> PlannerDecision
```
Validates `attempt_count` is a non-negative integer (`>= 0`, rejecting booleans).

---

## 5. Initial Planning Workflow (`evaluation=None`)

1. **`RETURN_INVALID`:** Returned if `not query_understanding.is_valid` or `query_understanding.final_query.strip()` is empty.
2. **`ASK_CLARIFICATION`:** Returned if `query_understanding.clarification_needed` is `True` (propagating `clarification_question`).
3. **`CALL_RAG`:** Returned otherwise using `query_to_use = query_understanding.final_query.strip()` (`attempt_number = attempt_count + 1`, `can_retry = next_attempt < max_attempts`), provided `attempt_count < max_attempts` (otherwise `ABSTAIN`).

---

## 6. Post-Evaluation Workflow & Precedence (`evaluation is not None`)

1. **`ABSTAIN` (`should_abstain` precedence):** Checked **first**—if `evaluation.should_abstain` is `True`, the Planner returns `ABSTAIN` even if `is_satisfactory` or `needs_retry` is also `True` (preventing contradictory Evaluator flags from forcing a bad accept or retry).
2. **`ACCEPT_RESULT`:** Returned if `evaluation.is_satisfactory` is `True`.
3. **`REWRITE_AND_RETRY`:** Evaluated if `evaluation.needs_retry` is `True`:
   - Verifies `attempt_count < max_attempts`.
   - Verifies `evaluation.suggested_query` is a non-empty string after `.strip()`.
   - Verifies normalized `suggested_query` is not in normalized `tried_queries`.
   - If all pass → returns `REWRITE_AND_RETRY` with the stripped `suggested_query`.
   - If any fail → returns `ABSTAIN`.
4. **`ABSTAIN` (fallback):** Returned if none of `should_abstain`, `is_satisfactory`, or valid `needs_retry` apply.

---

## 7. Retry Budget, `attempt_count` & Duplicate-Query Prevention

- **`attempt_count` Semantics:** Represents the number of **completed Full RAG Tool calls** (`0` before the first call, `1` after the initial `CALL_RAG`). With default `max_attempts = 2`, the Agent can perform **1 initial call + at most 1 retry** and never exceeds `max_attempts`.
- **Duplicate-Query Prevention:** `_normalize_query(text)` applies `" ".join(text.strip().lower().split())` to both `suggested_query` and `tried_queries`, blocking retries that only differ by case or whitespace so the Agent never wastes a RAG call repeating the same query.

---

## 8. Stateless Design & Future Main Agent Integration

`PlannerComponent` is **completely stateless**—it stores no conversation history or `tried_queries` internally. The future Main Agent will own the per-turn loop state (`attempt_count`, `tried_queries`), calling `planner.plan(...)` before the first Full RAG Tool invocation and again after each Evaluator check.

---

## 9. Files Created / Modified in Phase 4.3

| File | Action | Responsibility |
|---|---|---|
| [planner.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/agents/planner.py) | Created | `PlannerAction`, `EvaluationSummary`, `PlannerDecision`, `PlannerComponent` |
| [\_\_init\_\_.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/agents/__init__.py) | Modified | Added Planner exports while preserving all Phase 4.2 exports |
| [test_planner.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/tests/unit/test_planner.py) | Created | `11` unit tests covering initial, post-eval, precedence, budget, and duplicate-query cases |

---

## 10. Unit Test Results (`pytest`)

- **Planner unit tests (`backend\.venv\Scripts\python.exe -m pytest backend\tests\unit\test_planner.py -v`):**
  - **`11 passed, 0 failed, 0 skipped`** (`0.63s`).
- **Full backend unit test suite (`backend\.venv\Scripts\python.exe -m pytest backend\tests\unit -v`):**
  - **`141 passed, 0 failed, 0 skipped`** (`6` deprecation warnings in `6.27s`).

---

## 11. Protection Confirmation

All Phase 2 (`rag_query_service.py`, `qdrant_service.py`, `embedding_service.py`, `llm_service.py`), Phase 3 (`backend/app/core/config.py`, evaluation artifacts), and Phase 4.2 (`query_understanding.py`) implementations remain completely unchanged.
