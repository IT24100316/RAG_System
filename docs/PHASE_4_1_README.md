# Phase 4.1 – Existing RAG System Audit & Agentic Integration Design

**Project:** Advanced Agentic Text-based RAG System  
**Phase Status:** Completed (Step 1 of Phase 4 – Agentic RAG Architecture & Design)  
**Last Updated:** 2026-12-06

---

## 1. Phase 4.1 Overview & Objectives

**Phase 4.1** is a read-only architectural audit of the existing Phase 2 (Basic RAG) and Phase 3 (Evaluated & Locked RAG) backend, designed to establish a clean, non-duplicative integration plan for **Phase 4 (Agentic RAG)**.

- **Objectives:**
  1. Document the complete existing query-to-answer pipeline, services, schemas, and API routes.
  2. Verify all Phase 3 locked production parameters (`RAG_TOP_K`, `RAG_SCORE_THRESHOLD`, `LLM_TEMPERATURE`).
  3. Define how to expose the existing Basic RAG pipeline as a **single Agent-callable Full RAG Tool** without duplicating retrieval or answer-generation logic.
  4. Establish the Phase 4 Agentic architecture and step-by-step roadmap (`4.2`–`4.6`).

---

## 2. Existing Phase 2 Basic RAG Architecture

The Phase 2 backend is built on **FastAPI**, **SQLAlchemy (PostgreSQL)**, **Supabase Storage**, **Qdrant**, and **Google Gemini**:
- **Admin Ingestion Pipeline:** PDF upload → Supabase Storage → PyMuPDF text extraction (`pdf_extraction_service.py`) → `300`/`50` chunking (`chunking_service.py`) → `gemini-embedding-001` `RETRIEVAL_DOCUMENT` (`embedding_service.py`) → Qdrant `document_chunks` upsert tagged with `(document_id, ingestion_run_id)` (`qdrant_service.py`).
- **User Query Pipeline:** Stateless single-turn `POST /api/chat/query` → `RAGQueryService.answer_question(db, question)` → active-run lookup → query embedding → Qdrant cosine search → context building → Gemini generation → inline citation validation & payload-only citation construction.

---

## 3. Complete Existing RAG Query Workflow

1. **HTTP Entry (`POST /api/chat/query`):** [chat.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/api/routes/chat.py#L38-L101) validates `ChatQueryRequest` (`question`: `1..2000` chars, stripped) and calls `RAGQueryService.answer_question(db, payload.question)`.
2. **Active Knowledge Base Check:** `DocumentRepository.list_active_ingestion_runs(db)` fetches active `(document_id -> active_ingestion_run_id)` pairs. If empty, returns `EMPTY_KB_FALLBACK` (`used_fallback=True`, `0` external calls).
3. **Query Embedding:** `EmbeddingService.embed_query()` embeds the question using `gemini-embedding-001` (`RETRIEVAL_QUERY`, `768`-d, L2-normalized).
4. **Vector Retrieval & Threshold Gate:** `QdrantVectorStoreService.search_similar_chunks()` queries `document_chunks` filtered to active `ingestion_run_id`s with `limit=5` and `score_threshold=0.60`. If `0` chunks survive, returns `FALLBACK_ANSWER` immediately (`used_fallback=True`, `0` LLM calls).
5. **Context Construction:** `build_context(hits)` formats surviving `RetrievedChunk`s in descending similarity order as `[Source: <filename>, Page <page_number>]\n<text>`.
6. **LLM Generation:** `LLMService.generate_answer()` calls `gemini-3.5-flash-lite` (`temperature=0.0`, `SYSTEM_INSTRUCTION`, `build_rag_prompt()`).
7. **Citation Validation & Response Mapping:** `_validate_answer_and_build_citations()` strips unverified `[filename, Page X]` tags, deduplicates hits by `(document_id, page_number)`, builds `CitationItem`s (`220`-char `snippet`), and maps `RAGQueryResult` → `ChatQueryResponse`.

---

## 4. Phase 3 Finalized Production Configuration

Locked in [config.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/core/config.py#L48-L60) and verified on the Phase 3.6 Blind Holdout (`Hit@5=1.0000`, `Recall@5=0.9306`, `MRR=0.9444`, `OOS Fallback=1.0000`, `124/124` unit tests passing):

- **Embedding Model:** `gemini-embedding-001`
- **Embedding Dimensions:** `768` (`Distance.COSINE`, L2-normalized)
- **Retrieval Mode:** Dense semantic retrieval only
- **`RAG_TOP_K`:** `5`
- **`RAG_SCORE_THRESHOLD`:** `0.60`
- **LLM Model:** `gemini-3.5-flash-lite`
- **`LLM_TEMPERATURE`:** `0.0`
- **Reranker / Hybrid Retrieval:** **None** (Hybrid Search rejected in Phase 3.3; TinyBERT reranking rejected for production in Phase 3.4).

---

## 5. Existing Backend Folder Structure & Important Files

```text
backend/app/
├── main.py                              # create_app(), lifespan(), mounts /api routers
├── api/routes/
│   ├── chat.py                          # POST /api/chat/query -> query_documents()
│   ├── documents.py                     # Admin upload, reindex, delete, list routes
│   └── health.py                        # Health check routes
├── core/
│   ├── config.py                        # Settings, get_settings()
│   └── logging.py                       # setup_logging()
├── database/session.py                  # SessionLocal, get_db()
├── models/document.py                   # SQLAlchemy Document model
├── repositories/document_repository.py  # DocumentRepository.list_active_ingestion_runs()
├── schemas/
│   ├── chat.py                          # ChatQueryRequest, CitationResponse, ChatQueryResponse
│   ├── document.py
│   └── health.py
└── services/
    ├── chunking_service.py              # TextChunk (300/50)
    ├── embedding_service.py             # EmbeddingService, l2_normalize()
    ├── llm_service.py                   # LLMService, SYSTEM_INSTRUCTION, FALLBACK_ANSWER
    ├── qdrant_service.py                # QdrantVectorStoreService, RetrievedChunk
    ├── rag_query_service.py             # RAGQueryService, RAGQueryResult, CitationItem, build_context()
    ├── ingestion_service.py
    ├── pdf_extraction_service.py
    ├── storage_service.py
    └── health_service.py
```

---

## 6. Existing RAG Service Integration Readiness

- **Direct Reusability:** `RAGQueryService.answer_question(db, question)` is already cleanly decoupled from FastAPI HTTP error handling and returns a typed `RAGQueryResult` dataclass (`question`, `answer`, `citations`, `used_fallback`, `retrieved_chunks_count`, `model`, `temperature`).
- **Directory & Dependency Fit:** Adding `backend/app/tools/` and `backend/app/agents/` aligns with the existing layered structure (`api/routes → agents → tools → services → repositories`), avoiding circular imports as long as `app/tools/` imports only `app/services/` (never `app/api/routes/`) and `rag_query_service.py` remains agent-agnostic.

---

## 7. Proposed Phase 4 Agentic Architecture

**Core Architectural Decision:** The existing Basic RAG pipeline is **preserved and reused as a single Agent-callable Full RAG Tool** wrapping `RAGQueryService.answer_question()`. No duplicate retrieval or answer-generation pipeline will be created.

### Components
1. **Single Main Agent:** Central orchestrator coordinating query understanding, planning, tool invocation, answer evaluation, and conditional retry/abstention.
2. **Query Understanding & Rewriting Component:** Normalizes user questions, clarifies ambiguous phrasing, or reformulates queries for better dense retrieval when needed.
3. **Planner & Decision Making Component:** Decides whether to invoke the Full RAG Tool directly, rewrite and retry, or abstain (e.g., clearly out-of-scope or unanswerable after bounded retries).
4. **One Full RAG Tool (`FullRAGTool`):** Wraps `RAGQueryService.answer_question(db, query)` directly and returns structured `answer`, `citations`, `used_fallback`, and `retrieved_chunks_count`.
5. **Answer Evaluation Component:** Inspects the tool result (`used_fallback`, citation presence, and coverage of the user's question) to judge whether the answer is sufficient or needs one bounded reformulation retry.
6. **Conditional Retry & Abstention:** Enforces a strict retry cap (e.g., max `1`–`2` tool calls per user turn to respect Gemini Free Tier `15` RPM limits) and abstains cleanly (`FALLBACK_ANSWER`) when evidence is missing.

### API Endpoint Strategy
- **New Agent API Endpoint (e.g., `POST /api/agent/query`):** Frontend will later be switched to this new Agent endpoint.
- **Legacy Basic RAG Endpoint (`POST /api/chat/query`):** Remains available and untouched initially for backward compatibility and baseline comparison.

---

## 8. Agent-to-RAG Tool Integration Flow

```text
User Question
  → New Agent API Endpoint
  → Main Agent
      ├── 1. Query Understanding & Rewriting
      ├── 2. Planner & Decision Making
      ├── 3. Invoke Full RAG Tool ──▶ RAGQueryService.answer_question(db, query)
      │                                  └─ Embedding → Qdrant (Top-5, cos>=0.60) → Gemini (T=0.0) → Citations
      ├── 4. Answer Evaluation (check used_fallback, citations, completeness)
      └── 5. Conditional Retry (rewrite + 1 bounded retry) OR Final Answer / Abstention
  → Agent Response (answer, citations, used_fallback, agent trace/metadata)
```

---

## 9. Existing System Limitations & Integration Considerations

- **Stateless Single-Turn Basic RAG:** `RAGQueryService` has no multi-turn memory; any conversational context handling must live in the Agent layer before tool invocation.
- **Hidden Raw Chunks:** `RAGQueryResult` returns `CitationItem` (`220`-char `snippet`) rather than full retrieved chunk texts; if the Agent's Answer Evaluation component needs full chunk text later, a small optional field or helper can be evaluated without duplicating retrieval.
- **Multi-Page Citation Stripping:** `_INLINE_CITATION_RE` expects single `[filename, Page X]` tags and strips combined multi-page brackets (observed in Phase 3.5 & 3.6).
- **Gemini Free Tier `15` RPM Limit & Sync Blocking:** Because `EmbeddingService` and `LLMService` are synchronous and share the `15` RPM quota, the Main Agent must enforce strict step/retry limits.
- **Unauthenticated Endpoints:** `/api/chat/query` is unauthenticated in local dev; auth remains required before public deployment.

---

## 10. Phase 4 Development Roadmap (`4.2`–`4.6`)

- **Phase 4.2 – Full RAG Tool & Agent Schemas:** Implement `backend/app/tools/` wrapper around `RAGQueryService.answer_question()` and typed Agent request/response schemas.
- **Phase 4.3 – Query Rewriting, Planner & Answer Evaluator:** Implement the Main Agent components with strict retry bounds and abstention logic.
- **Phase 4.4 – New Agent API Endpoint & Unit Tests:** Expose the new Agent endpoint (keeping `POST /api/chat/query` intact) and add comprehensive mocked unit tests.
- **Phase 4.5 – Agentic RAG Evaluation:** Evaluate multi-step/rewriting behavior against the Tuning set (and an independent evaluation set, never reusing the consumed Phase 3.6 Blind Holdout).
- **Phase 4.6 – Frontend Integration & Final Verification:** Switch the frontend chat UI to the new Agent API endpoint and verify end-to-end.

---

## 11. Phase 4.1 Final Conclusion & Completion Status

- **Conclusion:** Our Phase 2 + Phase 3 Basic RAG pipeline (`RAGQueryService.answer_question`) is production-locked, well-tested (`124/124` unit tests passing), and ready to be wrapped directly as a single **Full RAG Tool** for Phase 4 Agentic orchestration.
- **Phase 4.1 Status:** **Complete** (read-only audit and integration design documented; zero source code or production config modified).
