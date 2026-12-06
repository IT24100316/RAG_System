# Phase 4.2 – Query Understanding & Rewriting

**Project:** Advanced Agentic Text-based RAG System  
**Phase Status:** Completed (Step 2 of Phase 4 – Agentic RAG Implementation)  
**Last Updated:** 2026-12-06

---

## 1. Phase 4.2 Overview & Responsibility

**Phase 4.2** implements the **Query Understanding & Conditional Rewriting** component inside `backend/app/agents/`. It serves as the first reasoning step of the Phase 4 Single Main Agent (not a separate external tool), responsible for:

1. Validating incoming user queries and detecting genuinely context-free queries before spending LLM/retrieval calls.
2. Identifying query intent (`factual`, `conceptual`, `comparative`, `procedural`, `clarification_needed`, `invalid_or_empty`).
3. Conditionally rewriting queries **only** when typos, fragmented grammar, or vague phrasing impair retrieval—while preserving exact technical terms and the original query.
4. Failing safely to `original_query` if Gemini is unavailable or returns invalid output, so the future Main Agent is never blocked from calling the Full RAG Tool.

---

## 2. Implementation Architecture & `analyze(query)` Workflow

Implemented in [query_understanding.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/agents/query_understanding.py) via `QueryUnderstandingComponent.analyze(query: str) -> QueryUnderstandingResult`:

```text
User Query
  ├── 1. Deterministic Validation (0 LLM calls)
  │     ├─ Non-str / empty / >2000 chars / punctuation-only ──▶ is_valid=False, intent="invalid_or_empty"
  │     └─ Context-free single filler word (_AMBIGUOUS_SINGLE_WORDS) ──▶ clarification_needed=True
  ├── 2. API Key Check
  │     └─ Missing GEMINI_API_KEY (and no injected client) ──▶ Fail-safe: needs_rewrite=False, final_query=original_query
  ├── 3. Gemini Structured JSON Analysis (gemini-3.5-flash-lite, temperature=0.0, response_mime_type="application/json")
  │     ├─ Transient error (429/5xx/timeout) ──▶ Exponential backoff retries (max_retries=2)
  │     └─ Permanent error / retries exhausted / malformed JSON ──▶ Fail-safe: needs_rewrite=False, final_query=original_query
  └── 4. Post-Validation & Preservation
        ├─ Preserve original_query verbatim (stripped)
        └─ Force final_query = original_query whenever needs_rewrite=False or rewrite is empty/unchanged
```

---

## 3. `QueryUnderstandingResult` Fields

| Field | Type | Description |
|---|---|---|
| `original_query` | `str` | Stripped original user query, never overwritten |
| `final_query` | `str` | Query passed downstream (`== original_query` when not rewritten or on fail-safe fallback) |
| `intent` | `QueryIntent` | Classified intent (`factual`, `conceptual`, `comparative`, `procedural`, `clarification_needed`, `invalid_or_empty`) |
| `needs_rewrite` | `bool` | `True` only when a genuine rewrite was applied |
| `rewrite_reason` | `Optional[str]` | Brief reason for rewrite or fail-safe fallback |
| `is_valid` | `bool` | `False` for non-string, empty, punctuation-only, or `> 2000`-char queries |
| `clarification_needed` | `bool` | `True` when the query genuinely lacks sufficient context |
| `clarification_question` | `Optional[str]` | Optional follow-up question when clarification is needed |
| `used_llm` | `bool` | Whether a Gemini call was attempted |
| `fallback_applied` | `bool` | `True` when fail-safe preservation of `original_query` was triggered |
| `model` | `Optional[str]` | Configured LLM model (`gemini-3.5-flash-lite`) |
| `latency_ms` | `float` | Execution time in milliseconds |

---

## 4. Deterministic Validation & Vague-Query Handling

- **Invalid/Empty Queries (`0` LLM calls):** Non-string inputs, empty/whitespace strings, queries `> 2000` characters, or punctuation-only strings return `is_valid=False`, `intent="invalid_or_empty"`, `final_query=""`.
- **Single-Word & Technical Query Handling:** Single-word queries are **not** blanket-rejected. Technical terms and acronyms such as `PCA`, `MYCIN`, `XCON`, `SelectKBest`, and `LOO` are treated as valid queries and sent through normally. Only genuinely context-free filler/deictic words in `_AMBIGUOUS_SINGLE_WORDS` (e.g., `"it"`, `"this"`, `"why"`, `"explain?"`) deterministically return `clarification_needed=True` without calling Gemini.

---

## 5. Gemini Analysis, Preservation & Fail-Safe Behavior

- **Model & Settings:** Uses `gemini-3.5-flash-lite` at `temperature = 0.0` with `response_mime_type="application/json"` and `_QUERY_UNDERSTANDING_SYSTEM_INSTRUCTION`.
- **Avoiding Unnecessary Rewrites:** The prompt instructs Gemini not to rewrite clear, well-formed queries and to preserve technical terms/acronyms verbatim. Post-validation enforces `final_query = original_query` whenever `needs_rewrite` is `False` or the returned rewrite is empty/identical.
- **Fail-Safe Behavior:**
  - **Missing API key:** Logs a warning and returns `fallback_applied=True`, `needs_rewrite=False`, `final_query=original_query`.
  - **Transient errors (`429`, `5xx`, timeouts):** Retries with exponential backoff (`max_retries=2`); if retries are exhausted, logs a sanitized warning (with `GEMINI_API_KEY` redacted via `_sanitize_error()`) and falls back to `original_query`.
  - **Permanent errors, empty responses, or malformed JSON:** Logs a sanitized warning and falls back to `original_query` (`needs_rewrite=False`, `fallback_applied=True`), ensuring the Main Agent can still invoke the Full RAG Tool.

---

## 6. Files Created

| File | Responsibility |
|---|---|
| [\_\_init\_\_.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/agents/__init__.py) | Exports `QueryIntent`, `QueryUnderstandingComponent`, `QueryUnderstandingResult` |
| [query_understanding.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/agents/query_understanding.py) | Query validation, intent classification, conditional rewriting, and fail-safe logic |
| [test_query_understanding.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/tests/unit/test_query_understanding.py) | `6` mocked unit tests covering clear, fragmented, technical, invalid/vague, retry/fail-safe, and malformed JSON cases |

---

## 7. Unit Test Results (`pytest`)

- **Query Understanding unit tests (`backend\.venv\Scripts\python.exe -m pytest backend\tests\unit\test_query_understanding.py -v`):**
  - **`6 passed, 0 failed, 0 skipped`** (`0.61s`, mocked `_FakeGenAIClient`, zero real Gemini calls).
- **Full backend unit test suite (`backend\.venv\Scripts\python.exe -m pytest backend\tests\unit -v`):**
  - **`130 passed, 0 failed, 0 skipped`** (`6` deprecation warnings in `6.21s`).

---

## 8. Future Main Agent Integration & Protection Confirmation

- **Main Agent Integration:** In upcoming Phase 4 steps, the Main Agent will call `QueryUnderstandingComponent.analyze(user_query)` first: returning early if `not res.is_valid` or `res.clarification_needed`, and otherwise passing `res.final_query` to the Planner / Full RAG Tool (`RAGQueryService.answer_question(db, res.final_query)`) while preserving `res.original_query`.
- **Phase 2 & Phase 3 Untouched:** No Phase 2 or Phase 3 source code, `backend/app/core/config.py`, `backend/requirements.txt`, or Phase 3 evaluation artifacts were modified.
