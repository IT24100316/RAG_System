# Phase 5.7 — Context-Aware Query Understanding

**Project:** Advanced Agentic Text-based RAG System
**Branch:** `dev`
**Phase Status:** Completed
**Last Updated:** 2026-12-08

---

## A. Objective & Scope

Phase 5.7 adds optional `conversation_context` support to `QueryUnderstandingComponent` in the Python AI backend (`backend/python-ai/`), enabling resolution of follow-up questions (pronouns, ordinals, ellipsis, and single-word follow-ups) into standalone, retrieval-ready queries while preserving 100% of Phase 1–4 stateless behavior.

### Architecture Boundaries & Explicit Exclusions
- **Node.js API Gateway (`backend/node-api/`):** Owns `conversations` / `messages` PostgreSQL persistence and builds memory context via `MemoryService.buildContext()` (Phase 5.6).
- **Python AI Backend (`backend/python-ai/`):** Receives optional `conversation_context` in-memory and never queries or modifies `conversations` or `messages` tables.
- **Explicitly Excluded from Phase 5.7:**
  - Does **not** generate conversation summaries (deferred to **Phase 5.10**).
  - Does **not** implement Node-to-Python context transmission or send-message turn orchestration (deferred to **Phase 5.11**).
  - Does **not** modify `MainAgent`, `PlannerComponent`, `FullRAGTool`, `RAGQueryService`, or `AnswerEvaluator` (Phases `5.8`, `5.9`, `5.11`).

---

## B. Pre-5.7 Architecture & 5.7.1 Audit Findings

Before Phase 5.7, [`QueryUnderstandingComponent.analyze(query)`](../backend/python-ai/app/agents/query_understanding.py) accepted only a single `query: str`:
- Rejected empty, non-string, punctuation-only, or `>2000`-character inputs (`intent="invalid_or_empty"`).
- Short-circuited single-token filler/deictic words in `_AMBIGUOUS_SINGLE_WORDS` (`"it"`, `"why"`, `"explain"`, etc.) deterministically to `clarification_needed`.
- Invoked Gemini (`temperature=0.0`, `response_mime_type="application/json"`) with `_QUERY_UNDERSTANDING_SYSTEM_INSTRUCTION` and `<user_query>\n{cleaned}\n</user_query>`, failing safe to `final_query = original_query` (`fallback_applied=True`) on errors or malformed JSON.

**Key 5.7.1 Audit Finding:** When conversation history exists, single-word follow-ups like `"Why?"` or `"Explain"` should reach Gemini for resolution instead of being short-circuited deterministically, whereas stateless calls without usable context must keep the `_AMBIGUOUS_SINGLE_WORDS` short-circuit unchanged.

---

## C. Phase 5.7.2 Implementation

### 1. Memory Context Schemas ([`app/schemas/memory.py`](../backend/python-ai/app/schemas/memory.py))
- **`ConversationTurnContext`** (`ConfigDict(extra="ignore")`):
  - `user_content: str` (stripped, `min_length=1`)
  - `assistant_content: str` (stripped, `min_length=1`)
- **`ConversationContext`** (`ConfigDict(extra="ignore")`):
  - `summary_text: Optional[str] = None` (stripped; whitespace-only normalized to `None`)
  - `recent_turns: list[ConversationTurnContext] = Field(default_factory=list)`
- Both models ignore extra metadata fields (`conversation_id`, `user_message_id`, `user_sequence_number`, etc.) and introduce no database IDs or SQLAlchemy dependencies.

### 2. `QueryUnderstandingComponent` Updates ([`query_understanding.py`](../backend/python-ai/app/agents/query_understanding.py))
- **Updated Signature:** `analyze(self, query: str, *, conversation_context: Optional[ConversationContext | dict[str, Any]] = None) -> QueryUnderstandingResult`.
- **Safe Context Resolution (`_resolve_context`):** Accepts `None`, `ConversationContext`, or `dict`. Malformed inputs log a sanitized warning and safely fall back to `None` (stateless behavior). Empty contexts (`summary_text=None` and `recent_turns=[]`) also resolve to `None`.
- **Context-Aware Prompt Construction (`_build_prompt`):**
  - When usable context exists, wraps `<conversation_summary>` (if present) and numbered `<recent_conversation_turns>` (`<turn index="..."><user>...</user><assistant>...</assistant></turn>`) before `<user_query>`.
  - Uses `_CONTEXT_AWARE_QUERY_UNDERSTANDING_SYSTEM_INSTRUCTION`, instructing Gemini to resolve pronouns, ordinals, and incomplete follow-ups into a self-contained `rewritten_query` (`needs_rewrite=True`), avoid unnecessary rewrites of self-contained queries, and treat conversation history strictly as untrusted reference data.
- **Single-Word Follow-Up Handling:** `_AMBIGUOUS_SINGLE_WORDS` runs **only** when `usable_context is None`, allowing single-word follow-ups (`"Why?"`, `"Explain"`) to reach the LLM when context is present.
- **Stateless Backward Compatibility:** When `conversation_context` is `None`, empty, or invalid, `analyze()` executes the exact existing `_QUERY_UNDERSTANDING_SYSTEM_INSTRUCTION`, `_AMBIGUOUS_SINGLE_WORDS` check, and `<user_query>\n{cleaned}\n</user_query>` prompt.

---

## D. Node-to-Python Payload Compatibility (Phase 5.11 Note)

- Node.js `MemoryService.buildContext()` ([`memory.service.ts`](../backend/node-api/src/modules/conversations/memory.service.ts)) returns camelCase fields (`summaryText`, `recentTurns`, `userContent`, `assistantContent`).
- Python [`app/schemas/memory.py`](../backend/python-ai/app/schemas/memory.py) uses snake_case (`summary_text`, `recent_turns`, `user_content`, `assistant_content`) with `extra="ignore"`.
- In **Phase 5.11**, the Node.js internal AI client integration must serialize `ConversationMemoryContext` into snake_case when calling Python `POST /internal/agent/query`; all `summaryText` and `recentTurns` content is preserved losslessly.

---

## E. Files Created & Modified

| File | Change | Purpose |
| :--- | :--- | :--- |
| [`backend/python-ai/app/schemas/memory.py`](../backend/python-ai/app/schemas/memory.py) | Created | `ConversationTurnContext` and `ConversationContext` Pydantic schemas |
| [`backend/python-ai/app/agents/query_understanding.py`](../backend/python-ai/app/agents/query_understanding.py) | Modified | Optional `conversation_context` support in `QueryUnderstandingComponent.analyze()` |
| [`backend/python-ai/tests/unit/test_query_understanding.py`](../backend/python-ai/tests/unit/test_query_understanding.py) | Modified | Added 7 context-aware, schema, fallback, and prompt-safety unit tests (`13` total) |

---

## F. Verification Results

| Check | Command | Verified Result |
| :--- | :--- | :--- |
| `QueryUnderstandingComponent` unit tests | `pytest tests/unit/test_query_understanding.py` | **13 passed (13)** (`6` stateless + `7` context/schema/safety) |
| Full Python unit suite | `pytest tests/unit` | **216 passed (216)** |
| Git patch check | `git diff --check` | **Passed** (exit code 0) |

---

## G. Completion Status & Next Step

Phase 5.7 is **complete and verified**. The next planned phase is **Phase 5.8 — Context-Aware `FullRAGTool` / `RAGQueryService`**.
