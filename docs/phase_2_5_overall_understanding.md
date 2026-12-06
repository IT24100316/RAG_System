# Phase 2.5 – RAG Query Pipeline & User Chat Integration: Overall Understanding

## PART 1 – Phase 2.5 Overall Purpose

### 1. Why did we need Phase 2.5?
Before Phase 2.5, our system could **ingest** PDFs (extract text, split into chunks, create embeddings, and store them in Qdrant), and it had a placeholder User Chat page. However, a user could **not** ask a question and get an answer back. Phase 2.5 builds the **query side** of RAG (Retrieval-Augmented Generation) so users can ask questions in plain English and receive grounded answers with exact document and page citations.

### 2. What problem does it solve?
- **Hallucination:** A normal LLM (Large Language Model) answers from memory and can invent facts. Phase 2.5 instructs the LLM to answer **only** from retrieved PDF chunks.
- **Stale or partial re-index data:** If an admin is currently re-indexing a PDF (or a re-index failed), users must still search the **previously active** version—not half-written chunks. Phase 2.5 enforces strict active-run filtering.
- **Fake citations:** Even if instructed, an LLM might guess a filename or page number. Phase 2.5 validates every citation against actual retrieved Qdrant metadata.

### 3. What existed before Phase 2.5?
- **Phase 1:** FastAPI skeleton, health endpoint (`/api/health`), and React placeholder pages (`Home`, `UserChat`, `AdminDashboard`).
- **Phase 2.3:** Chunking & answer evaluation experiments (`300/50` chunking selected, `gemini-embedding-001` at `768` dims, `gemini-3.5-flash-lite` verified).
- **Phase 2.4:** Automated PDF ingestion pipeline (`POST /api/admin/documents/upload`, Supabase Storage, PostgreSQL metadata with `active_ingestion_run_id`, PyMuPDF extraction, `300/50` chunking, Gemini document embeddings, Qdrant `document_chunks` collection).

### 4. What new capabilities did Phase 2.5 introduce?
1. Active-run lookup in PostgreSQL (`DocumentRepository.list_active_ingestion_runs`).
2. Query embedding (`EmbeddingService.embed_query` with `RETRIEVAL_QUERY`).
3. Filtered, payload-validated Qdrant vector retrieval (`QdrantVectorStoreService.search_similar_chunks`).
4. Grounded Gemini answer generation (`LLMService.generate_answer` with `temperature=0.0` and basic prompt-injection handling).
5. End-to-end RAG orchestration + citation validation (`RAGQueryService.answer_question`).
6. Public query API endpoint (`POST /api/chat/query`) and schemas (`ChatQueryRequest`, `ChatQueryResponse`).
7. Live React User Chat UI (`frontend/src/api/chat.js` and `frontend/src/pages/UserChat.jsx`) with Source References sidebar, fallback badges, loading/error states, and duplicate-submit protection.

### 5. Final expected behavior after Phase 2.5
When a user asks a question in **User Chat**:
- If no PDFs are indexed yet, the system immediately returns an **Empty Knowledge Base** message without calling Gemini.
- If PDFs are indexed, it searches only active ingestion runs in Qdrant, sends up to Top-5 chunks to Gemini, verifies citations, and displays the answer alongside **Source References** (`filename`, `Page`, `Chunk #`, `Score`, `snippet`).
- If the PDFs do not contain the answer, it replies `"I could not find this information in the uploaded documents."` (`used_fallback: true`) with `0` citations.

---

## PART 2 – Overall Architecture

### Component-by-Component Breakdown

| Step | Component | File | Responsibility | Input | Output | Communicates With |
| :---: | :--- | :--- | :--- | :--- | :--- | :--- |
| 1 | **React User Chat UI** | `frontend/src/pages/UserChat.jsx` | Captures question, blocks empty/duplicate submits, displays answers, fallbacks, errors, and Source References | User text input | Rendered chat message + citations sidebar | `queryChat()` in `frontend/src/api/chat.js` |
| 2 | **Frontend Chat API Client** | `frontend/src/api/chat.js` | Validates `1..2000` chars, sends `POST /api/chat/query`, maps HTTP errors to `ChatApiError` | Trimmed `question` string | Parsed `ChatQueryResponse` JSON | FastAPI `POST /api/chat/query` |
| 3 | **FastAPI Chat Route** | `backend/app/api/routes/chat.py` | Validates request via `ChatQueryRequest`, opens DB session, calls `RAGQueryService`, maps exceptions to HTTP `422/502/503/500`, redacts secrets | `ChatQueryRequest` + `Session` | `ChatQueryResponse` | `RAGQueryService.answer_question()` |
| 4 | **RAG Query Orchestrator** | `backend/app/services/rag_query_service.py` | Coordinates active-run lookup, query embedding, Qdrant search, context formatting, LLM call, and citation validation | `db: Session`, `question: str` | `RAGQueryResult` | `DocumentRepository`, `EmbeddingService`, `QdrantVectorStoreService`, `LLMService` |
| 5 | **Active-Run Repository** | `backend/app/repositories/document_repository.py` | Queries PostgreSQL for `{document_id: active_ingestion_run_id}` where `active_ingestion_run_id IS NOT NULL` | `db: Session` | `dict[UUID, UUID]` | Returned to `RAGQueryService` |
| 6 | **Query Embedding** | `backend/app/services/embedding_service.py` | Converts question into a `768`-dim L2-normalized vector using `gemini-embedding-001` (`RETRIEVAL_QUERY`) | `query_text: str` | `list[float]` (length `768`) | Returned to `RAGQueryService` |
| 7 | **Qdrant Retrieval** | `backend/app/services/qdrant_service.py` | Filters `document_chunks` by `MatchAny` on active run IDs, runs `query_points()`, validates `(document_id, ingestion_run_id)` pairs & citation fields | `query_vector`, `active_runs`, `top_k=5` | `list[RetrievedChunk]` | Returned to `RAGQueryService` |
| 8 | **Context Preparation** | `backend/app/services/rag_query_service.py` (`build_context`) | Formats validated retrieved chunks into `[Source: filename, Page X]` blocks | `Sequence[RetrievedChunk]` | Formatted `context: str` | Passed to `LLMService` |
| 9 | **Gemini LLM Service** | `backend/app/services/llm_service.py` | Wraps context & question in `<context>` / `<question>` tags, calls `gemini-3.5-flash-lite` (`temperature=0.0`) with retries | `question`, `context` | `LLMGenerationResult` (`answer`, `used_fallback`, `model`, `temperature`) | Returned to `RAGQueryService` |
| 10 | **Citation Validation** | `backend/app/services/rag_query_service.py` (`_validate_answer_and_build_citations`) | Strips unverified inline `[filename, Page X]` tags and builds deduplicated `CitationItem` objects strictly from Qdrant payloads | `answer`, `hits`, `used_fallback` | `(cleaned_answer, list[CitationItem])` | Returned through `chat.py` to React UI |

### Architecture Diagram

```mermaid
flowchart TD
    U["User"] --> UI["React User Chat UI (UserChat.jsx)"]
    UI --> API["Frontend API Client (chat.js)"]
    API -->|"POST /api/chat/query"| Route["FastAPI Chat Route (chat.py)"]
    Route --> Orch["RAG Orchestrator (RAGQueryService)"]
    Orch -->|"1. Active runs?"| PG["PostgreSQL (DocumentRepository)"]
    PG -->|"empty dict"| EmptyFB["Return EMPTY_KB_FALLBACK (0 external calls)"]
    Orch -->|"2. Embed question"| Emb["EmbeddingService (embed_query / RETRIEVAL_QUERY)"]
    Orch -->|"3. Vector search + pair check"| QD["Qdrant (document_chunks)"]
    QD -->|"0 hits"| NoHitFB["Return FALLBACK_ANSWER (skip LLM)"]
    Orch -->|"4. build_context()"| Ctx["Formatted Context Blocks"]
    Ctx -->|"5. Grounded generation"| LLM["LLMService (gemini-3.5-flash-lite, temp=0.0)"]
    LLM --> Cit["Citation Validator (_validate_answer_and_build_citations)"]
    Cit --> Route
    Route -->|"ChatQueryResponse JSON"| API
    API --> UI
```

---

## PART 3 – Step-by-Step Implementation

Phase 2.5 was implemented in **8 sequential steps**:

1. **Step 1 – Config & Active-Run Repository**
   - *Why:* Configure the LLM model/temperature safely and query only searchable documents in PostgreSQL.
   - *Implemented:* Added `GEMINI_LLM_MODEL="gemini-3.5-flash-lite"`, `LLM_TEMPERATURE=0.0` (validated `0.0 <= T <= 2.0`), `RAG_TOP_K=5`, `RAG_SCORE_THRESHOLD=None` in `backend/app/core/config.py` and `backend/.env.example`; implemented `DocumentRepository.list_active_ingestion_runs(db)` in `backend/app/repositories/document_repository.py`.
   - *Input → Output:* `db: Session` → `dict[uuid.UUID, uuid.UUID]` (`document_id -> active_ingestion_run_id`).
   - *Key decision:* Filter on `active_ingestion_run_id IS NOT NULL` rather than `status == "indexed"`, so if an admin starts re-indexing an already-indexed PDF (or a re-index fails), the old `active_ingestion_run_id` stays searchable.
   - *Example:* Document `D1` is `indexed` with run `R1`, then starts re-indexing as `R2` (`status="processing"`, `active_ingestion_run_id=R1`). Queries still receive `{D1: R1}`.

2. **Step 2 – Query Embedding**
   - *Why:* Convert the user's question into the exact same vector space as stored PDF chunks.
   - *Implemented:* `EmbeddingService.embed_query(query_text)` in `backend/app/services/embedding_service.py` using `gemini-embedding-001`, `task_type="RETRIEVAL_QUERY"`, `output_dimensionality=768`, L2 normalization, and existing retry logic.
   - *Input → Output:* Non-empty `query_text: str` → L2-normalized `768`-dim `list[float]`.
   - *Connection:* Passes the query vector into Step 3 (`QdrantVectorStoreService.search_similar_chunks`).

3. **Step 3 – Qdrant Retrieval**
   - *Why:* Retrieve up to Top-5 most similar chunks from active runs while rejecting orphaned or mismatched points.
   - *Implemented:* `RetrievedChunk` dataclass, `QdrantVectorStoreService.search_similar_chunks()`, and `_parse_validated_hit()` in `backend/app/services/qdrant_service.py`.
   - *Input → Output:* `(query_vector, active_runs, top_k=5)` → `list[RetrievedChunk]`.
   - *Key decision:* Qdrant pre-filters with `MatchAny` on `ingestion_run_id`, and Python post-validates **both** `document_id in active_map` **and** `active_map[document_id] == ingestion_run_id`, plus valid `filename`, integer `page_number >= 1`, integer `chunk_index >= 0`, and non-empty `text`.

4. **Step 4 – LLM Generation Service**
   - *Why:* Generate grounded answers with basic prompt-injection handling and retry logic.
   - *Implemented:* `LLMService`, `LLMGenerationResult`, `SYSTEM_INSTRUCTION`, `FALLBACK_ANSWER`, and `build_rag_prompt()` in `backend/app/services/llm_service.py` using `google-genai==1.15.0` (`types.GenerateContentConfig`).
   - *Input → Output:* `(question, context)` → `LLMGenerationResult`.
   - *Key decision:* Explicit `<context>` and `<question>` delimiters + instruction to treat `<context>` as untrusted reference data; retries transient HTTP (`408, 429, 500, 502, 503, 504`) errors with exponential backoff and redacts `GEMINI_API_KEY`.

5. **Step 5 – RAG Query Orchestrator**
   - *Why:* Connect Steps 1–4 into one clean pipeline with short-circuit fallbacks and citation verification.
   - *Implemented:* `RAGQueryService`, `RAGQueryResult`, `CitationItem`, `build_context()`, and `_validate_answer_and_build_citations()` in `backend/app/services/rag_query_service.py`.
   - *Input → Output:* `(db, question)` → `RAGQueryResult`.
   - *Key decision:* Short-circuits on empty KB (`0` external calls) and empty Qdrant hits (skips LLM call); builds citations exclusively from Qdrant payloads, never from LLM-invented filenames/pages.

6. **Step 6 – Chat API Routes & Schemas**
   - *Why:* Expose `RAGQueryService` over HTTP with clean Pydantic validation and error mapping.
   - *Implemented:* `backend/app/schemas/chat.py`, `backend/app/api/routes/chat.py` (`POST /api/chat/query`), and router registration in `backend/app/main.py`.
   - *Input → Output:* JSON `{"question": "..."}` → `ChatQueryResponse` JSON.

7. **Step 7 – Live E2E Integration & Temperature Evaluation**
   - *Why:* Verify real services (Supabase Dev PostgreSQL, private `rag-documents-dev` bucket, local Qdrant, Gemini) and compare temperatures `0.0`, `0.2`, `0.5` on identical Top-5 retrieved contexts.
   - *Key decision:* Kept `LLM_TEMPERATURE=0.0` as default because it completed all evaluation runs with accurate, grounded, properly cited answers on the tested questions and showed the highest run-to-run consistency.

8. **Step 8 – Frontend Integration**
   - *Why:* Connect the React UI to `POST /api/chat/query`.
   - *Implemented:* `frontend/src/api/chat.js` (`queryChat`, `ChatApiError`) and `frontend/src/pages/UserChat.jsx` (chat history, loading state, duplicate-submit guard, grounded vs. fallback badges, Source References sidebar, error alert).

---

## PART 4 – Deep Technical Explanation

### A. Query Embedding
- **What & Why:** Computers cannot compare word meanings directly; an embedding converts text into a list of `768` numbers (a vector) where similar meanings sit close together in geometric space.
- **Why `gemini-embedding-001` & `RETRIEVAL_QUERY`:** Document chunks were embedded during Phase 2.4 using `gemini-embedding-001` with `task_type="RETRIEVAL_DOCUMENT"`. Queries use `RETRIEVAL_QUERY` because Gemini's asymmetric embedding model optimizes short questions differently from longer document passages, while keeping both in the exact same `768`-dimensional vector space.
- **L2 Normalization & Qdrant Cosine Distance:**
  - `l2_normalize()` in `backend/app/services/embedding_service.py` divides each vector coordinate by its Euclidean length ($\sqrt{\sum x_i^2}$) so the resulting vector has unit length (`||v|| = 1`, skipping division if `abs(norm - 1.0) <= 1e-6`), and rejects `NaN/Inf` or zero-norm vectors.
  - Cosine similarity is mathematically scale-invariant ($\cos\theta = \frac{a \cdot b}{\|a\|\|b\|}$), so L2 normalization is **not** mathematically required for cosine similarity to ignore vector magnitude.
  - We explicitly normalize both document and query embeddings to maintain a consistent unit-length vector convention and validate vectors against invalid values (`NaN`/`Inf`) and zero norms before using them with Qdrant's `Cosine` distance metric.

### B. Qdrant Retrieval & Active Ingestion Run Lifecycle
- **Top-K (`RAG_TOP_K = 5`):** `RAG_TOP_K=5` is the initial Phase 2.5 baseline configuration (retrieving up to 5 chunks per query). It was **not** experimentally tuned or proven universally optimal in Phase 2.5; Top-K tuning and retrieval optimization are planned as future work in **Phase 3**.
- **Active Ingestion Run Lifecycle (Phase 2.4 → Phase 2.5):**
  1. **During re-indexing:** `DocumentRepository.claim_for_processing()` sets `status = "processing"` in PostgreSQL while **preserving** the previous `active_ingestion_run_id`.
  2. **Upsert new run:** `IngestionService` upserts new vectors into Qdrant tagged with the new `run_id` (separate from the old `active_ingestion_run_id`).
  3. **Promotion on success:** Only after Qdrant upsert succeeds does `DocumentRepository.mark_indexed()` update `active_ingestion_run_id = run_id` and `status = "indexed"` in PostgreSQL (and only *then* are older runs' vectors deleted from Qdrant).
  4. **Preservation on failure:** If re-indexing fails before `mark_indexed()`, `IngestionService._cleanup_failed_run()` deletes any partial vectors for the failed `run_id`, and `DocumentRepository.mark_failed()` sets `status = "failed"` while **still preserving** the previous `active_ingestion_run_id`.
  5. **Query-time filtering & validation:** `DocumentRepository.list_active_ingestion_runs(db)` queries all documents where `active_ingestion_run_id IS NOT NULL` (even if `status` is currently `"processing"` or `"failed"` from a later re-index attempt). `QdrantVectorStoreService.search_similar_chunks()` filters Qdrant using `MatchAny` on `ingestion_run_id`, and `_parse_validated_hit()` double-checks `active_map.get(doc_id) == run_id`.
- **Payload Metadata Validated:** `document_id` (UUID), `ingestion_run_id` (UUID), `filename` (non-empty `str`), `page_number` (`int >= 1`), `chunk_index` (`int >= 0`), `text` (non-empty `str`), and optional `total_pages`. Invalid points are logged and skipped.

### C. Context Preparation
- `build_context(hits)` joins each `RetrievedChunk` in descending similarity order as:
  ```text
  [Source: manual.pdf, Page 2]
  <chunk text>
  ```
- This preserves exact filename and page number per chunk so Gemini can emit `[manual.pdf, Page 2]` inline.
- If `active_runs` is empty or `hits` is empty, `RAGQueryService` returns `EMPTY_KB_FALLBACK` or `FALLBACK_ANSWER` immediately without calling Gemini.

### D. Gemini LLM, Prompt-Injection Handling & Retry Logic
- **Model & Temperature:** `gemini-3.5-flash-lite` with `LLM_TEMPERATURE=0.0`. Temperature controls sampling randomness: lowering it to `0.0` reduces sampling randomness and generally improves consistency for factual Q&A, **though it does not guarantee identical responses across every API call** (in Step 7, 3 of 4 questions produced verbatim identical answers across repeated runs at `0.0`, while 1 question still showed minor phrasing variation).
- **Prompt Structure & Basic Prompt-Injection Handling:** `SYSTEM_INSTRUCTION` instructs the model to answer only from `<context>` and treat retrieved text as untrusted reference data, and `build_rag_prompt()` separates `<context>...</context>` and `<question>...</question>` with explicit delimiter tags. This provides **basic prompt-injection handling** through explicit instructions and context separation, **not a complete security guarantee** against adversarial text inside documents.
- **Unsupported Context:** If `<context>` lacks evidence, `SYSTEM_INSTRUCTION` instructs Gemini to reply with `FALLBACK_ANSWER` (`"I could not find this information in the uploaded documents."`), which `LLMService` detects (`used_fallback = FALLBACK_ANSWER.lower() in answer_text.lower()`).
- **Retry & Error-Handling Details (`llm_service.py` and `embedding_service.py`):**
  - Inspected directly in both `LLMService` and `EmbeddingService`: both default to `max_retries = 3` and loop `for attempt in range(self.max_retries + 1)` — meaning **1 initial attempt + 3 additional retries = 4 total attempts**.
  - Both use **exponential backoff**: `delay = base_retry_delay_sec * (2 ** attempt)` with `base_retry_delay_sec = 1.0` → sleep delays of `1.0s`, `2.0s`, `4.0s` between retries.
  - Both classify **transient errors** (retried) as HTTP status codes `{408, 429, 500, 502, 503, 504}`, Python `TimeoutError` / `ConnectionError`, or messages containing keywords (`"rate limit"`, `"resource_exhausted"`, `"too many requests"`, `"temporarily unavailable"`, `"service unavailable"`, `"internal error"`, `"deadline exceeded"`, `"timed out"`, `"timeout"`, `"connection reset"`).
  - Both **fail immediately** (zero retries) on **permanent status codes** `{400, 401, 403, 404, 422}` and on validation/service errors (`LLMServiceError` / `EmbeddingServiceError`, such as missing API key, empty LLM text, wrong embedding count/dimension, or `NaN/Inf`/zero-norm vectors).
  - Both call `_sanitize_error()` to replace `self._api_key` with `"[REDACTED]"` in raised exceptions and retry warning logs. (Note: the retry logic is implemented independently in each service rather than shared from a single helper.)

### E. Citations
- **Generation & Validation:** `_validate_answer_and_build_citations()` scans the LLM answer with `_INLINE_CITATION_RE` (`\[([^\[\]]+?),\s*Page\s+(\d+)\]`).
  - Any `[filename, Page X]` **not** present in the retrieved `hits` set is stripped from the answer text.
  - Deduplicated `CitationItem` objects (one highest-scoring chunk per `(document_id, page_number)` via `_deduplicate_hits()`) are constructed **strictly** from Qdrant payloads (`document_id`, `filename`, `page_number`, `chunk_index`, `round(score, 4)`, and a `<= 220`-char `_make_snippet(hit.text)`).
  - If `used_fallback` is `True`, `citations` is forced to `[]`.

### F. RAG Orchestration
Inside `RAGQueryService.answer_question(db, question)`:
1. Validate non-empty `question`.
2. Fetch `active_runs` from PostgreSQL (short-circuit if empty).
3. Embed `question` with `RETRIEVAL_QUERY`.
4. Search Qdrant for up to Top-5 validated chunks (short-circuit if empty).
5. Build labeled context and call `LLMService.generate_answer()`.
6. Validate inline citations and assemble payload-only `CitationItem` list.
7. Return `RAGQueryResult`.

---

## PART 5 – Complete Request Lifecycle

Suppose a user asks: **`"What is machine learning?"`**

```mermaid
sequenceDiagram
    participant U as User
    participant UI as UserChat.jsx
    participant API as chat.js
    participant Route as chat.py
    participant Orch as RAGQueryService
    participant PG as PostgreSQL
    participant Emb as EmbeddingService
    participant QD as Qdrant
    participant LLM as LLMService (Gemini)

    U->>UI: Types "What is machine learning?" & presses Enter
    UI->>API: queryChat("What is machine learning?")
    API->>Route: POST /api/chat/query {"question": "What is machine learning?"}
    Route->>Route: ChatQueryRequest trims & validates (1..2000 chars)
    Route->>Orch: answer_question(db, "What is machine learning?")
    Orch->>PG: DocumentRepository.list_active_ingestion_runs(db)
    PG-->>Orch: {doc_id: run_id}
    Orch->>Emb: embed_query("What is machine learning?")
    Emb-->>Orch: 768-d normalized vector
    Orch->>QD: search_similar_chunks(vector, active_runs, top_k=5)
    QD-->>Orch: list[RetrievedChunk] (validated payloads)
    Orch->>Orch: build_context(hits)
    Orch->>LLM: generate_answer(question, context)
    LLM-->>Orch: LLMGenerationResult (answer, used_fallback=False)
    Orch->>Orch: _validate_answer_and_build_citations()
    Orch-->>Route: RAGQueryResult
    Route-->>API: 200 OK ChatQueryResponse JSON
    API-->>UI: Normalized response
    UI-->>U: Renders Grounded Answer + Source References sidebar
```

1. **Submit (`UserChat.jsx` → `handleSubmit`):** Prevents empty submit and duplicate in-flight requests (`inFlightRef`), shows `"Sending..."`, calls `queryChat(trimmed)`.
2. **HTTP Request (`chat.js` → `queryChat`):** Sends `POST http://127.0.0.1:8000/api/chat/query` with `{"question": "What is machine learning?"}`.
3. **Request Validation (`chat.py` / `schemas/chat.py`):** FastAPI validates `ChatQueryRequest` (trims whitespace, enforces `1..2000` chars) and injects `db` via `get_db` and `RAGQueryService` via `get_rag_query_service`.
4. **Active Runs & Query Embedding (`rag_query_service.py` + `embedding_service.py`):** `DocumentRepository.list_active_ingestion_runs(db)` returns active `(doc_id, run_id)` pairs; `embed_query()` calls `gemini-embedding-001` (`RETRIEVAL_QUERY`, `768` dims, L2-normalized).
5. **Qdrant Search & Validation (`qdrant_service.py`):** `search_similar_chunks()` runs `query_points()` with `MatchAny` on active run IDs and `limit=5`; `_parse_validated_hit()` verifies `(doc_id, run_id)` and citation fields.
6. **Context & LLM (`rag_query_service.py` + `llm_service.py`):** `build_context(hits)` formats `[Source: filename, Page X]` blocks; `LLMService.generate_answer()` calls `gemini-3.5-flash-lite` at `temperature=0.0`.
7. **Citation Validation & Response (`rag_query_service.py` → `chat.py` → `UserChat.jsx`):** `_validate_answer_and_build_citations()` strips any unverified inline citations and returns payload-only `CitationResponse` items; `UserChat.jsx` renders the **Grounded Answer** card and populates **Source References**.

---

## PART 6 – API Explanation

- **Endpoint:** `POST /api/chat/query` (defined in `backend/app/api/routes/chat.py`, mounted under `/api` in `backend/app/main.py`).
- **Request Schema (`ChatQueryRequest`):**
  ```json
  {
    "question": "What is machine learning?"
  }
  ```
  - `question`: required `string`, whitespace-trimmed before validation, `min_length=1`, `max_length=2000`.
- **Success Response (`200 OK` – `ChatQueryResponse`):**
  ```json
  {
    "question": "What is machine learning?",
    "answer": "Machine learning is a subset of AI that learns patterns from data [ml_intro.pdf, Page 2].",
    "citations": [
      {
        "document_id": "d43e02a1-cdfc-4f8c-9474-1de6fce93b6d",
        "filename": "ml_intro.pdf",
        "page_number": 2,
        "chunk_index": 3,
        "score": 0.8142,
        "snippet": "Machine learning is a subset of artificial intelligence..."
      }
    ],
    "used_fallback": false,
    "retrieved_chunks_count": 5
  }
  ```
  *(Note: payload values above are illustrative; field names and types match `ChatQueryResponse` and `CitationResponse` in `backend/app/schemas/chat.py`.)*
- **Fallback Responses (`200 OK`, `used_fallback: true`, `citations: []`):**
  - **Empty KB (`retrieved_chunks_count: 0`):** `"No indexed documents are currently available in the knowledge base. Please upload and index at least one PDF document first."`
  - **No Qdrant hits (`retrieved_chunks_count: 0`) or insufficient context (`retrieved_chunks_count > 0`):** `"I could not find this information in the uploaded documents."`
- **Validation & Server Errors:**
  - `422 Unprocessable Entity`: Invalid/empty/too-long `question` (`ChatQueryRequest` or `RAGQueryError`).
  - `503 Service Unavailable`: `QdrantServiceError`, or unconfigured `GEMINI_API_KEY` / `GEMINI_LLM_MODEL`.
  - `502 Bad Gateway`: Upstream Gemini embedding or LLM failure (`EmbeddingServiceError` / `LLMServiceError`).
  - `500 Internal Server Error`: Sanitized generic message for unexpected exceptions.

---

## PART 7 – Configuration and Technical Decisions

| Setting | Actual Value (`config.py` / `.env.example`) | What It Controls | Classification & Basis |
| :--- | :--- | :--- | :--- |
| `GEMINI_LLM_MODEL` | `"gemini-3.5-flash-lite"` | Gemini model used for answer generation | **Env-configurable**; verified compatible in Phase 2.3/2.5 |
| `LLM_TEMPERATURE` | `0.0` | Sampling randomness (`0.0`–`2.0` validated) | **Env-configurable**; **experimentally evaluated** in Step 7 (`0.0`, `0.2`, `0.5`) — kept `0.0` for consistency |
| `GEMINI_EMBEDDING_MODEL` | `"gemini-embedding-001"` | Embedding model for docs & queries | **Env-configurable**; verified in Phase 2.3/2.4 |
| `QDRANT_VECTOR_SIZE` | `768` | Embedding vector dimensions | **Env-configurable**; selected in Phase 2.3/2.4 |
| `QDRANT_DISTANCE_METRIC` | `"Cosine"` | Qdrant vector similarity metric | **Env-configurable**; standard metric paired with L2-normalized embeddings |
| `RAG_TOP_K` | `5` | Max chunks retrieved per query | **Env-configurable**; **baseline value** for Phase 2.5 (future tuning in Phase 3) |
| `RAG_SCORE_THRESHOLD` | `None` (empty in `.env.example`) | Optional minimum Qdrant similarity score | **Env-configurable**; **baseline (`None`)** (future tuning in Phase 3) |
| `CHUNK_SIZE` / `CHUNK_OVERLAP` | `300` / `50` | Token-aware PDF chunk size & overlap | **Env-configurable**; **experimentally evaluated** in Phase 2.3 (`eval_chunking_a_300_50`) |
| `EMBEDDING_BATCH_SIZE` | `20` | Chunks per Gemini batch embed call (ingestion) | **Env-configurable** (`config.py` / `.env.example`) |
| Query Task Type | `"RETRIEVAL_QUERY"` | Gemini embedding task hint for queries | **Fixed in code** (`EmbeddingService.embed_query()`) |
| Document Task Type | `"RETRIEVAL_DOCUMENT"` | Gemini embedding task hint for chunks | **Fixed in code** (`EmbeddingService._embed_batch_with_retry()`) |
| Retry Settings (`LLMService` & `EmbeddingService`) | `max_retries=3`, `base_retry_delay_sec=1.0` | `4` total attempts with `1s/2s/4s` backoff | **Fixed defaults in code** (constructor params) |
| Citation Snippet Max Length | `220` chars | Truncated excerpt length in `CitationItem` | **Fixed default in code** (`_make_snippet(max_len=220)`) |
| Chat Question Length | `1`–`2000` chars | Trimmed user question length limit | **Fixed in code** (`ChatQueryRequest` & `chat.js`) |

---

## PART 8 – Error Handling and Edge Cases

| Case | How Phase 2.5 Handles It | Verification Status |
| :--- | :--- | :--- |
| **Empty knowledge base** | `list_active_ingestion_runs` returns `{}` → returns `EMPTY_KB_FALLBACK` (`0` external calls); UI shows amber `Empty Knowledge Base` badge | **Automated unit tests** (`test_rag_query_service.py`, `test_chat_routes.py`) + **Live HTTP check** |
| **No relevant Qdrant chunks** | `hits == []` → returns `FALLBACK_ANSWER` (`used_fallback=True`, skips LLM call) | **Automated unit tests** (`test_rag_query_service.py`, `test_chat_routes.py`) |
| **Insufficient context** | LLM instructed to reply with `FALLBACK_ANSWER`; `citations` forced to `[]`; UI shows amber `Insufficient Context` badge | **Automated unit tests** + **Live E2E** (Step 7 Q4) + **Manual browser check** (mocked) |
| **Invalid query** | Frontend disables empty submit (`UserChat.jsx`) & `queryChat()` checks `1..2000` chars; backend `ChatQueryRequest` + `RAGQueryService` enforce `1..2000` non-whitespace chars (`422`) | **Automated unit tests** (`test_chat_routes.py`) + **Manual browser check** |
| **Embedding API failure** | Retries transient errors (`1` initial + `3` retries); `EmbeddingServiceError` → HTTP `503` (unconfigured) or `502` (upstream); secrets redacted | **Automated unit tests** (`test_embedding_service.py`, `test_chat_routes.py`) |
| **Qdrant failure** | `QdrantServiceError` → HTTP `503 Service Unavailable`; secrets redacted | **Automated unit tests** (`test_qdrant_vector_store.py`, `test_chat_routes.py`) |
| **Gemini LLM failure / Rate limits** | `LLMService` retries transient errors (`429`, `503`, etc.) up to `3` retries (`4` total attempts) with `1s/2s/4s` backoff; permanent errors fail fast; HTTP `502` / `503` returned | **Automated unit tests** (`test_llm_service.py`, `test_chat_routes.py`) + **Observed live** (`429 RESOURCE_EXHAUSTED` at 15 RPM in Step 7 Part D) |
| **Invalid citation references** | `_validate_answer_and_build_citations()` strips unverified `[filename, Page X]` tags and builds `citations` solely from Qdrant payloads | **Automated unit tests** (`test_rag_query_service.py`) |
| **Backend unavailable / Frontend API errors** | `queryChat()` throws `ChatApiError`; `UserChat.jsx` renders dismissible `Query failed` alert banner (`role="alert"`) and never treats errors as fallback answers | **Automated JS unit test** (`api.test.mjs`) + **Manual browser check** (mocked `503`) |
| **Loading state & Duplicate submissions** | `isLoading` + `inFlightRef` guard in `UserChat.jsx` disable input/button and show `"Sending..."` + loading indicator | **Manual browser check** (mocked `1.2s` delay) |

---

## PART 9 – Testing and Verification

### 1. Automated Unit Tests (Mocked)
- `pytest backend\tests\unit -v`: **124 passed, 6 warnings** (0 failures, 0 skipped), including:
  - `test_document_repository.py`: settings defaults, `LLM_TEMPERATURE` validation, `list_active_ingestion_runs`
  - `test_embedding_service.py`: `embed_query` (`RETRIEVAL_QUERY`, `768` dims, L2 norm, invalid/error handling)
  - `test_qdrant_vector_store.py`: `search_similar_chunks` `MatchAny`, `(doc_id, run_id)` mismatch rejection, invalid citation payload skipping
  - `test_llm_service.py`: 4 tests (temperature passing, prompt structure, fallback detection, empty/retry/redaction)
  - `test_rag_query_service.py`: 5 tests (success, empty KB, empty retrieval, hallucinated citation stripping, error propagation)
  - `test_chat_routes.py`: 4 tests (`200` serialization, `422` validation, fallbacks, `502`/`503` mapping & secret redaction)

### 2. Live Integration / E2E Tests (Real Services)
- Executed in Step 7 against a real Uvicorn server (`127.0.0.1:8010`), Supabase Dev PostgreSQL, private `rag-documents-dev` Storage bucket, local Qdrant, and live Gemini API using isolated synthetic PDF `phase25_test_c799a6b73d01.pdf` (`2` pages, `7` chunks):
  - `3` in-scope queries (`Q1_page1`, `Q2_page2`, `Q3_cross_page`) returned grounded answers with verified `[filename, Page X]` citations (`retrieved_chunks_count=5`, `used_fallback=false`).
  - `1` out-of-scope query (`Q4_out_of_scope`) returned `FALLBACK_ANSWER` (`used_fallback=true`, `citations=[]`, `retrieved_chunks_count=5`).
  - Full cleanup confirmed `0` documents in PostgreSQL, `0` objects in Storage, and `0` points in Qdrant `document_chunks`.

### 3. Temperature Evaluation (Step 7 Part D)
- **What was measured:** Answer correctness, completeness, grounding, citation validity, run-to-run consistency (2 repeated runs per question), and API/quota errors across `4` synthetic questions (`Q1`–`Q4`) using identical Top-5 retrieved chunks per question (`8` scheduled LLM calls per temperature, `24` total).
- **Completed answer evaluations vs. API rate-limit errors:**
  - `temperature=0.0`: **8 / 8** calls completed; all 8 completed answers were accurate, grounded, and validly cited for the tested questions, with the highest run-to-run consistency (`Q1`, `Q3`, `Q4` verbatim identical across Run 1 and Run 2; `Q2` had minor phrasing variation).
  - `temperature=0.2`: **8 / 8** calls completed; all 8 completed answers were accurate, grounded, and validly cited for the tested questions, with minor phrasing variations between runs.
  - `temperature=0.5`: **3 / 8** calls completed (`Q1_page1` Run 1 & Run 2, `Q4_out_of_scope` Run 2); **5 / 8** calls (`Q2_page2` Run 1 & 2, `Q3_cross_page` Run 1 & 2, `Q4_out_of_scope` Run 1) failed with Gemini Free Tier `429 RESOURCE_EXHAUSTED` (`15` requests/minute limit on `gemini-3.5-flash-lite`).
- **Important nuance:** The 5 `429` errors were recorded separately as API rate-limit failures and were **not** counted as answer-quality failures. The `3` completed `0.5` answers were accurate and validly cited for those tested cases. These results apply specifically to the 4 tested synthetic questions and conditions, not as a universal guarantee.

### 4. Frontend Build & Manual Browser Verification (Step 8)
- `npm --prefix frontend run build`: **Passed** (`vite v6.4.6`, 0 errors).
- Live HTTP check against Vite (`127.0.0.1:5173`) + FastAPI (`127.0.0.1:8000`) confirmed `200 OK` on `/`, `/api/health`, and empty-KB `POST /api/chat/query`.
- **Manual browser verification** on `http://127.0.0.1:5173/chat` (executed manually by the user with live backend + DevTools mock script) verified empty-input guard, live empty-KB fallback, loading state + duplicate-submit guard, grounded citations, sidebar switching, insufficient-context fallback, HTTP `503` error banner, and Clear Chat. *(Automated Chrome DevTools MCP was not executed because `DevToolsActivePort` was not enabled on the host.)*

---

## PART 10 – What Phase 2.5 Does NOT Implement

Based on the project codebase and roadmap, the following features are **not** implemented in Phase 2.5:

- **Phase 3 – Retrieval Optimization (Deferred):**
  - Top-K tuning (`RAG_TOP_K=5` is an untuned initial baseline).
  - Similarity threshold evaluation (`RAG_SCORE_THRESHOLD=None`).
  - Hybrid search, BM25 lexical matching, and reranking.
- **Phase 4 – Agentic AI Implementation (Deferred):**
  - LangGraph stateful agent orchestration (Phase 2.5 uses a single-pass, non-agentic `RAGQueryService` pipeline, not LangGraph).
  - Query rewriting / reformulation and multi-step agent reasoning workflows.
  *(Note: earlier Phase 2.4 docs in `docs/phase_2_4_pipeline_implementation_README.md` briefly grouped LangGraph under Phase 3, and `docs/architecture.md` refers to it as a "Future Phase"; under the approved roadmap, retrieval optimization is Phase 3 and Agentic AI / LangGraph is Phase 4.)*
- **Other Deferred / Out-of-Scope Items:**
  - **OCR and image-based PDF understanding:** Deferred / out of scope (Phase 2 handles text-based PDFs via PyMuPDF).
  - **Persistent chat history in PostgreSQL:** Not implemented (`UserChat.jsx` stores messages in browser React state, cleared on refresh).
  - **Authentication & RBAC:** Not implemented (explicitly deferred until before any public/cloud deployment).
  - **Admin Dashboard UI integration:** Not part of Phase 2.5 (handled separately in Phase 2.6).

---

## PART 11 – Final Summary

### 1. What Phase 2.5 Achieved
Phase 2.5 turned the system from a document-storage pipeline into a working **Question-Answering RAG application**: users can ask questions in React, the backend retrieves only active, verified PDF chunks from Qdrant, Gemini generates a grounded answer at `temperature=0.0`, and every citation is verified against real Qdrant metadata before reaching the UI.

### 2. Complete Data Flow
1. User submits a question in `UserChat.jsx`.
2. `chat.js` sends `POST /api/chat/query` to FastAPI (`chat.py`).
3. `RAGQueryService` fetches active `(document_id, active_ingestion_run_id)` pairs from PostgreSQL.
4. `EmbeddingService.embed_query()` embeds the question (`gemini-embedding-001`, `RETRIEVAL_QUERY`, `768` dims, L2-normalized).
5. `QdrantVectorStoreService.search_similar_chunks()` retrieves up to Top-5 chunks filtered by active runs and validates every payload.
6. `build_context()` formats chunks and `LLMService.generate_answer()` calls `gemini-3.5-flash-lite` (`temperature=0.0`).
7. `_validate_answer_and_build_citations()` strips unverified inline citations and returns payload-only citations to `UserChat.jsx`.

### 3. Most Important Files to Understand First
1. `backend/app/services/rag_query_service.py` (orchestration + citation validation)
2. `backend/app/services/llm_service.py` (prompting, temperature, retries)
3. `backend/app/services/qdrant_service.py` (`search_similar_chunks` & active-run validation)
4. `backend/app/services/embedding_service.py` (`embed_query`, `l2_normalize`, retries)
5. `backend/app/api/routes/chat.py` & `backend/app/schemas/chat.py` (HTTP API & error mapping)
6. `frontend/src/api/chat.js` & `frontend/src/pages/UserChat.jsx` (React integration)

### 4. Key Concepts to Learn
- **Asymmetric Retrieval Embeddings** (`RETRIEVAL_DOCUMENT` vs. `RETRIEVAL_QUERY`) & **L2 Vector Normalization**.
- **Active-Run Isolation** (`active_ingestion_run_id` preventing stale/partial re-index leakage).
- **Grounding and basic prompt-injection handling** (`SYSTEM_INSTRUCTION`, `<context>` delimiters).
- **LLM temperature and response consistency** (`temperature=0.0`).
- **Payload-Only Citation Verification** (never trusting LLM-generated filenames/page numbers blindly).

### 5. How Phase 2.5 Connects to Phase 2.4 Ingestion
Phase 2.4 writes PDFs into Supabase Storage, stores `active_ingestion_run_id` in PostgreSQL, and upserts `300/50` chunk vectors with `RETRIEVAL_DOCUMENT` into Qdrant `document_chunks`. Phase 2.5 reads that exact `active_ingestion_run_id` map from PostgreSQL, embeds queries with `RETRIEVAL_QUERY` into the same `768`-dim Qdrant space, and turns those stored chunks into cited answers.
