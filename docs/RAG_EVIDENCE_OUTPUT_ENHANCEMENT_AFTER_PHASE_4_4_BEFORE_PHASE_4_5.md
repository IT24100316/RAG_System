# RAG Evidence Output Enhancement (After Phase 4.4, Before Phase 4.5)

**Project:** Advanced Agentic Text-based RAG System  
**Status:** Completed (Supporting Enhancement — Not a Separate Development Phase)  
**Last Updated:** 2026-12-06

---

## 1. Position in Project Timeline

```text
Phase 4.4 – Full RAG Tool (Completed)

↓

RAG Evidence Output Enhancement (Completed – Supporting Enhancement)

↓

Phase 4.5 – Evaluator (Next)
```

---

## 2. Why This Enhancement Was Needed

Previously, `RAGQueryService.answer_question(db, question)` returned `RAGQueryResult` with the generated answer, deduplicated `CitationItem`s (`220`-char preview `snippet`s), `used_fallback`, and `retrieved_chunks_count`—while keeping the full `RetrievedChunk` texts used by `build_context(hits)` internal. As a result, `FullRAGToolResult` exposed citations rather than the complete retrieved evidence.

The upcoming **Phase 4.5 Answer Evaluator** needs access to the **complete retrieved chunk texts and metadata** actually passed into the LLM prompt so it can accurately evaluate:
- Answer relevance
- Groundedness and citation support
- Retrieval sufficiency
- Answer completeness

---

## 3. Previous vs. Enhanced Architecture

| Component | Previous Behaviour | Enhanced Behaviour |
|---|---|---|
| `RAGQueryResult` (`rag_query_service.py`) | Returned `question`, `answer`, `citations`, `used_fallback`, `retrieved_chunks_count`, `model`, `temperature` | Adds `retrieved_chunks: list[RetrievedChunk] = field(default_factory=list)` containing the exact `hits` passed to `build_context(hits)` |
| `FullRAGToolResult` (`full_rag_tool.py`) | Mapped only `citations` (`ToolCitation` with `220`-char `snippet`s) | Adds `ToolEvidenceChunk` and `retrieved_chunks: list[ToolEvidenceChunk] = Field(default_factory=list)` preserving all retrieved chunks in original order |

---

## 4. Updated Data Flow

1. Qdrant retrieves validated `hits: list[RetrievedChunk]` via `search_similar_chunks()`.
2. The exact same `hits` are passed to `build_context(hits)`.
3. The existing RAG pipeline generates the answer and validates citations.
4. `RAGQueryResult` returns `retrieved_chunks=list(hits)` alongside `answer` and `citations`.
5. `FullRAGTool.run()` maps every chunk in `RAGQueryResult.retrieved_chunks` into `ToolEvidenceChunk` without changing order, text, scores, or metadata.
6. The future **Phase 4.5 Evaluator** can consume `FullRAGToolResult.retrieved_chunks` directly.

---

## 5. Preserved Evidence Fields (`ToolEvidenceChunk`)

Every `ToolEvidenceChunk` preserves all eight fields from `RetrievedChunk` without truncation:

1. `document_id` (`str`)
2. `ingestion_run_id` (`str`)
3. `filename` (`str`)
4. `page_number` (`int`)
5. `chunk_index` (`int`)
6. `total_pages` (`Optional[int]`)
7. `text` (`str` — full untruncated chunk text)
8. `score` (`float`)

---

## 6. Important Behaviour & Edge Cases

- **Zero Extra Calls:** Reuses the exact chunks already retrieved—no second Qdrant retrieval, no additional embedding generation, and no additional LLM answer generation.
- **LLM Fallback After Successful Retrieval:** If Qdrant retrieval succeeded (`hits` non-empty) and `LLMService` later returned `FALLBACK_ANSWER`, `RAGQueryResult.retrieved_chunks` (and `FullRAGToolResult.retrieved_chunks`) still preserves the retrieved chunks.
- **Empty KB or Empty Retrieval:** Returns `retrieved_chunks == []`.
- **Tool Errors:** Preserves existing error semantics (`success=False`, `used_fallback=False`, sanitized `error_message`) and never invents evidence.

---

## 7. API Compatibility

- The user-facing **`POST /api/chat/query`** endpoint ([chat.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/api/routes/chat.py)) and **`ChatQueryResponse`** ([schemas/chat.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/schemas/chat.py)) remain **100% unchanged**.
- Full retrieved chunk texts are exposed **internally** through `FullRAGToolResult` for the Agent/Evaluator and are **not** serialized in the user-facing chat API response.

---

## 8. Files Modified

| File | Responsibility |
|---|---|
| [rag_query_service.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/services/rag_query_service.py) | Added `retrieved_chunks` field (`default_factory=list`) to `RAGQueryResult` and returned `list(hits)` |
| [full_rag_tool.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/tools/full_rag_tool.py) | Added `ToolEvidenceChunk` and `retrieved_chunks` mapping on `FullRAGToolResult` |
| [\_\_init\_\_.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/tools/__init__.py) | Exported `ToolEvidenceChunk` |
| [test_rag_query_service.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/tests/unit/test_rag_query_service.py) | Verified exact `hits` preservation, LLM fallback preservation, and `[]` on empty fallbacks |
| [test_full_rag_tool.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/tests/unit/test_full_rag_tool.py) | Verified all 8 `ToolEvidenceChunk` fields, full text preservation, and `[]` on fallback/error |

---

## 9. Testing Results (`pytest`)

- **Targeted Tests (`test_rag_query_service.py`, `test_full_rag_tool.py`, `test_chat_routes.py`):** **`18 passed, 0 failed, 0 skipped`** (`2.96s`), including **`4/4` Chat API compatibility tests passed**.
- **Full Backend Unit Test Suite (`backend/tests/unit`):** **`150 passed, 0 failed, 0 skipped`** (`6.11s`).
- **Warnings:** `6` pre-existing third-party deprecation warnings (`starlette` `BlockingPortal` and `SwigPy*`/`swigvarlink`), unrelated to test assertions and not test failures.

---

## 10. Impact on Existing Architecture

- **Phase 2 Basic RAG** remains intact.
- **Phase 3 retrieval configuration (`Top-K = 5`, `score_threshold = 0.60`, `LLM_TEMPERATURE = 0.0`) and evaluation results** remain unchanged.
- **Phase 4.4 Full RAG Tool** remains intact, now exposing complete chunk evidence in `FullRAGToolResult.retrieved_chunks`.
- **No retrieval or generation algorithm** was changed; this supporting enhancement prepares the exact evidence required by the upcoming **Phase 4.5 Evaluator**.
