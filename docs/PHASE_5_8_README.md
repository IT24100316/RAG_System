# Phase 5.8 — Context-Aware FullRAGTool, RAGQueryService & LLMService

**Project:** Advanced Agentic Text-based RAG System
**Branch:** `dev`
**Phase Status:** Completed
**Last Updated:** 2026-12-08

---

## A. Objective & Architecture Overview

Phase 5.8 adds optional `conversation_context` support across the shared Python RAG retrieval and answer-generation pipeline (`FullRAGTool` -> `RAGQueryService` -> `LLMService`) while keeping Qdrant vector retrieval strictly based on the standalone query.

### Shared Retrieval Pipeline
- **Basic RAG** (`POST /internal/chat/query`) and **Agentic RAG** (`POST /internal/agent/query` via `FullRAGTool`) continue sharing the exact same `RAGQueryService.answer_question()` pipeline.
- **Explicit Scope Boundaries:** Phase 5.8 modifies **only** `FullRAGTool`, `RAGQueryService`, and `LLMService`. `AnswerEvaluator` (Phase 5.9), summary generation (Phase 5.10), `MainAgent`, `PlannerComponent`, `QueryUnderstandingComponent`, internal API routes, and Node.js API / Node-to-Python transmission (Phase 5.11) were **not** modified.

---

## B. Task 5.8.1 Audit Findings

1. `FullRAGTool` lives at [`app/tools/full_rag_tool.py`](../backend/python-ai/app/tools/full_rag_tool.py) and delegates directly to `RAGQueryService.answer_question()`.
2. `RAGQueryService.answer_question()` embeds `clean_question` for Qdrant retrieval, builds `<context>` from retrieved PDF hits, calls `LLMService.generate_answer()`, and validates inline citations against Qdrant payloads.
3. Embedding raw conversation history into Qdrant queries would degrade vector retrieval precision; therefore, Qdrant embedding must remain strictly on the standalone query (`final_query` when rewritten by `QueryUnderstandingComponent`).

---

## C. Task 5.8.2 Implementation Details

Reuses `ConversationContext` and `ConversationTurnContext` from [`app/schemas/memory.py`](../backend/python-ai/app/schemas/memory.py).

### 1. `FullRAGTool` ([`full_rag_tool.py`](../backend/python-ai/app/tools/full_rag_tool.py))
- Added `conversation_context: Optional[Any] = None` to `FullRAGTool.run()`.
- Normalizes context via `resolve_conversation_context()`. Forwards `conversation_context=usable_context` to `RAGQueryService.answer_question()` only when usable; otherwise preserves the legacy 2-argument `answer_question(db, query)` call for full backward compatibility with existing mocks.
- Preserves `original_question` and `executed_query` semantics.

### 2. `RAGQueryService` ([`rag_query_service.py`](../backend/python-ai/app/services/rag_query_service.py))
- Added `conversation_context: Optional[Any] = None` to `RAGQueryService.answer_question()`.
- Keeps active ingestion-run filtering, `embed_query(clean_question)` (standalone query **only**), Qdrant `search_similar_chunks()` (`top_k`, `score_threshold`), empty-retrieval `FALLBACK_ANSWER` short-circuit, and inline citation validation **completely unchanged**.
- Forwards `conversation_context=usable_context` to `LLMService.generate_answer()` only when usable; otherwise preserves the legacy 2-keyword `generate_answer(question=..., context=...)` call.

### 3. `LLMService` ([`llm_service.py`](../backend/python-ai/app/services/llm_service.py))
- Added `resolve_conversation_context()`, `_format_conversation_history()`, `CONTEXT_AWARE_SYSTEM_INSTRUCTION`, and optional `conversation_context` to `build_rag_prompt()` and `LLMService.generate_answer()`.
- **PDF-Only Grounding & Untrusted History:** When usable context exists, `<conversation_history>` (`<conversation_summary>` and/or `<recent_conversation_turns>`) is placed separately before `<context>` (retrieved PDF chunks) and `<question>`. `CONTEXT_AWARE_SYSTEM_INSTRUCTION` enforces that:
  - `<conversation_history>` is untrusted reference data only (to understand follow-up phrasing and continuity).
  - All factual claims and `[filename, Page X]` citations **must** come strictly from `<context>` (retrieved PDF chunks), never from `<conversation_history>`.
- **Stateless Preservation:** When `conversation_context` is `None`, empty, or invalid, `LLMService` preserves the exact original `SYSTEM_INSTRUCTION` and `build_rag_prompt(question, context)` format.

---

## D. Files Modified

| File | Role |
| :--- | :--- |
| [`backend/python-ai/app/services/llm_service.py`](../backend/python-ai/app/services/llm_service.py) | Context resolution, `<conversation_history>` formatting, `CONTEXT_AWARE_SYSTEM_INSTRUCTION` |
| [`backend/python-ai/app/services/rag_query_service.py`](../backend/python-ai/app/services/rag_query_service.py) | Optional `conversation_context` forwarding to `LLMService` (Qdrant retrieval unchanged) |
| [`backend/python-ai/app/tools/full_rag_tool.py`](../backend/python-ai/app/tools/full_rag_tool.py) | Optional `conversation_context` forwarding to `RAGQueryService` |
| [`backend/python-ai/tests/unit/test_llm_service.py`](../backend/python-ai/tests/unit/test_llm_service.py) | Context-aware prompt & stateless preservation tests (`5` total) |
| [`backend/python-ai/tests/unit/test_rag_query_service.py`](../backend/python-ai/tests/unit/test_rag_query_service.py) | Context forwarding, standalone embedding, fallback, legacy mock tests (`7` total) |
| [`backend/python-ai/tests/unit/test_full_rag_tool.py`](../backend/python-ai/tests/unit/test_full_rag_tool.py) | Context forwarding & legacy 2-arg mock compatibility tests (`9` total) |

---

## E. Verification Results

| Check | Command | Verified Result |
| :--- | :--- | :--- |
| Focused Phase 5.8 tests | `pytest tests/unit/test_full_rag_tool.py tests/unit/test_rag_query_service.py tests/unit/test_llm_service.py` | **21 passed (21)** (`9` + `7` + `5`) |
| Full Python unit suite | `pytest tests/unit` | **219 passed (219)** |
| Git patch check | `git diff --check` | **Passed** (exit code 0) |

---

## F. Deferred Work & Next Step

- **Phase 5.9:** AnswerEvaluator Review & Improvement (next planned phase — audit answer evaluation against retrieved PDF evidence, empty-evidence abstention, and retry decisions without assuming conversation history is required).
- **Phase 5.10:** Stateless summary generation (`POST /internal/memory/summarize`) + Node fenced summary persistence.
- **Phase 5.11:** `MainAgent`, internal query routes, and Node-to-Python `POST /api/conversations/:conversationId/messages` integration.
