# Phase 4.4 – Full RAG Tool

**Project:** Advanced Agentic Text-based RAG System  
**Phase Status:** Completed (Step 4 of Phase 4 – Agentic RAG Implementation)  
**Last Updated:** 2026-12-06

---

## 1. Purpose of the Full RAG Tool

**Phase 4.4** implements `FullRAGTool` in `backend/app/tools/full_rag_tool.py` as the single Agent-callable tool that wraps our production-locked Phase 2 + Phase 3 Basic RAG pipeline (`RAGQueryService.answer_question(db, query)`).

- **Why Reuse Existing Basic RAG:** Phase 3 already evaluated and locked our retrieval and generation configuration (`gemini-embedding-001`, `768`-d Cosine, `RAG_TOP_K = 5`, `RAG_SCORE_THRESHOLD = 0.60`, `gemini-3.5-flash-lite`, `LLM_TEMPERATURE = 0.0`) on the Blind Holdout. Wrapping `RAGQueryService.answer_question()` directly avoids duplicating embedding, Qdrant search, context building, LLM generation, or citation validation logic—and avoids unnecessary HTTP round-trips to `/api/chat/query`.

---

## 2. Files Created

| File | Responsibility |
|---|---|
| [\_\_init\_\_.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/tools/__init__.py) | Exports `FullRAGTool`, `FullRAGToolResult`, `ToolCitation` |
| [full_rag_tool.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/tools/full_rag_tool.py) | Implements `FullRAGTool`, `FullRAGToolResult`, `ToolCitation`, and `_sanitize_error()` |
| [test_full_rag_tool.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/tests/unit/test_full_rag_tool.py) | `8` mocked unit tests (zero real Gemini or Qdrant calls) |

---

## 3. Data Models ([full_rag_tool.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/tools/full_rag_tool.py))

### `ToolCitation`
| Field | Type | Description |
|---|---|---|
| `document_id` | `str` | Source document UUID from Qdrant payload |
| `filename` | `str` | Source PDF filename |
| `page_number` | `int` | 1-based page number |
| `chunk_index` | `int` | 0-based chunk index |
| `score` | `float` | Cosine similarity score (rounded to 4 decimals by `RAGQueryService`) |
| `snippet` | `str` | `220`-char preview snippet from `CitationItem` |

### `FullRAGToolResult`
| Field | Type | Description |
|---|---|---|
| `original_question` | `str` | Original user question (defaults to `query` if `original_question` omitted) |
| `executed_query` | `str` | Exact query string passed to `RAGQueryService.answer_question(db, query)` |
| `answer` | `str` | Validated answer returned by `RAGQueryService` (`""` on tool error) |
| `citations` | `list[ToolCitation]` | Mapped citations from `RAGQueryResult.citations` |
| `citation_count` | `int` | `len(citations)` |
| `similarity_scores` | `list[float]` | `[c.score for c in citations]` |
| `top_score` | `Optional[float]` | `max(similarity_scores)` if non-empty, else `None` |
| `used_fallback` | `bool` | `RAGQueryResult.used_fallback` (kept `False` on tool errors) |
| `retrieved_chunks_count` | `int` | Number of chunks retrieved (`RAGQueryResult.retrieved_chunks_count`) |
| `model` | `Optional[str]` | LLM model reported by `RAGQueryResult` |
| `temperature` | `Optional[float]` | LLM temperature reported by `RAGQueryResult` |
| `success` | `bool` | `True` when `RAGQueryService` succeeded; `False` on invalid input or exception |
| `error_type` | `Optional[str]` | Exception class name on tool error |
| `error_message` | `Optional[str]` | Sanitized error message with secrets redacted |
| `latency_ms` | `float` | Tool execution duration in milliseconds |

---

## 4. `FullRAGTool.run(...)` Workflow & Contracts

```python
FullRAGTool(*, rag_service: Optional[RAGQueryService] = None, settings: Optional[Settings] = None)
run(db: Session, query: str, *, original_question: Optional[str] = None) -> FullRAGToolResult
```

1. **Query Preservation:** Stores `original_question` and `executed_query` separately and passes `query` directly to `self._rag_service.answer_question(db, query)` without any additional rewriting.
2. **Input Validation:** Non-string, empty, or whitespace-only `query` values return `success=False`, `used_fallback=False`, `error_type="RAGQueryError"` without calling `RAGQueryService`.
3. **Citation & Score Mapping:** Maps `RAGQueryResult.citations` to `ToolCitation`s, computing `citation_count`, `similarity_scores`, and `top_score`. *(Full retrieved chunk text is not exposed because `RAGQueryResult` keeps raw `RetrievedChunk` texts internal.)*
4. **Error Handling & Secret Sanitization:** Catches `RAGQueryError`, `QdrantServiceError`, `EmbeddingServiceError`, `LLMServiceError`, and unexpected `Exception`, redacts `GEMINI_API_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, and `QDRANT_API_KEY` via `_sanitize_error()`, and returns `success=False` (`used_fallback=False`).
5. **`success` vs. `used_fallback` Separation:**
   - Valid empty-KB / OOS fallback from `RAGQueryService` → `success=True, used_fallback=True`.
   - Invalid input or raised exception → `success=False, used_fallback=False`.
6. **Database Session Ownership:** The caller owns the SQLAlchemy `Session` (`db`); `FullRAGTool.run()` never creates, commits, rolls back, or closes `db`.

---

## 5. Unit Test Coverage & Results (`pytest`)

- **Full RAG Tool tests (`backend\.venv\Scripts\python.exe -m pytest backend\tests\unit\test_full_rag_tool.py -v`):**
  - **`8 passed, 0 failed, 0 skipped`** (`5` deprecation warnings, `2.21s`).
- **Full backend unit test suite (`backend\.venv\Scripts\python.exe -m pytest backend\tests\unit -v`):**
  - **`149 passed, 0 failed, 0 skipped`** (`6` deprecation warnings in `5.63s`).

---

## 6. Not Implemented Yet (Upcoming Phase 4 Steps)

- **Answer Evaluator** (post-RAG sufficiency/groundedness evaluation)
- **Single Main Agent** (coordinating Query Understanding, Planner, Full RAG Tool, and Evaluator)
- **New Agent API Endpoint** (e.g., `POST /api/agent/query`)
- **Frontend Integration** (switching User Chat to the Agent endpoint)

All Phase 2, Phase 3, Phase 4.2, and Phase 4.3 implementations remain completely unchanged.
