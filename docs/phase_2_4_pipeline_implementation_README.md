# Phase 2.4: Automated Document Ingestion Pipeline — Complete Learning Guide

This guide explains everything built in **Phase 2.4** of the **Advanced Agentic Text-based RAG System**, in simple English, based on the actual source files, migrations, tests, and live E2E verification results.

---

## PART 1 – Overall Understanding of Phase 2.4

- **Main Objective:** Build the automated backend **document ingestion pipeline** so that whenever an admin uploads a PDF, the system automatically extracts its text, splits it into chunks, generates Gemini embeddings, indexes them into Qdrant, and tracks the document lifecycle in PostgreSQL.
- **What the System Did Before Phase 2.4:**
  - Phase 2.1 created PostgreSQL + `documents` table.
  - Phase 2.2 added `POST /api/admin/documents/upload` which validated a PDF, saved it to Supabase private Storage, marked `status = "uploaded"`, and stopped there.
  - Phase 2.3 experimentally chose `CHUNK_SIZE = 300`, `CHUNK_OVERLAP = 50`, `gemini-embedding-001` (`768` dims, L2-normalized, `RETRIEVAL_DOCUMENT` / `RETRIEVAL_QUERY`), and Qdrant `Cosine` similarity.
- **What New Capabilities Phase 2.4 Added:**
  - Automatic background PDF ingestion on upload (`uploaded → processing → indexed / failed`).
  - Safe zero-downtime re-indexing (`POST /api/admin/documents/{id}/reindex`).
  - Safe multi-store deletion (`DELETE /api/admin/documents/{id}`).
  - Claim ownership (`processing_claim_id`), per-batch heartbeats (`processing_heartbeat_at`), and startup recovery (`lifespan`).
- **Why Each Technology Has One Clear Job (Instead of Putting Everything in PostgreSQL):**
  - **PostgreSQL (Supabase):** Relational metadata, status lifecycle, claim ownership, and active run pointers (`documents` table). Fast, atomic row locking, not designed for 20 MB binary blobs or 768-d ANN vector search.
  - **Supabase Private Storage:** Durable, cheap binary storage for original PDFs (`rag-documents-dev`).
  - **Qdrant (Vector Database):** High-speed similarity search over `768`-dimensional vectors + payload filtering (`document_chunks` collection).
  - **Gemini Embeddings (`gemini-embedding-001`):** Turns text chunks into semantic numerical vectors.
  - **FastAPI + `BackgroundTasks`:** Serves HTTP APIs quickly (`201`/`202`) while running heavy PDF/API work in the background.

**Simple Real-World Example:**
When an admin clicks **Upload** on `Machine_Learning_Basics.pdf`, FastAPI saves the PDF in Supabase Storage, creates a PostgreSQL row (`status="uploaded"`), and immediately returns `201 Created`. In the background, FastAPI extracts page-by-page text, splits each page into `300`-char chunks (`50` overlap), embeds them with Gemini, stores the vectors in Qdrant, and flips PostgreSQL to `status="indexed"`.

---

## PART 2 – Complete Architecture

```mermaid
flowchart TD
    A["Admin / Client"] -->|"POST /api/admin/documents/upload"| B["FastAPI Route (documents.py)"]
    B -->|"1. create_uploading (upload_token)"| C["DocumentRepository -> PostgreSQL"]
    B -->|"2. upload_pdf"| D["StorageService -> Supabase Private Bucket"]
    B -->|"3. mark_uploaded (status='uploaded')"| C
    B -->|"4. Return 201 + schedule BackgroundTasks"| E["run_ingestion_background (Fresh SessionLocal)"]
    E --> F["IngestionService.ingest_document"]
    F -->|"5. claim_for_processing (processing_claim_id)"| C
    F -->|"6. download_pdf(storage_path, bucket)"| D
    F -->|"7. extract_pages (1-based, clean_text)"| G["PdfExtractionService (PyMuPDF)"]
    G -->|"8. chunk_extracted_pdf (300/50)"| H["ChunkingService"]
    H -->|"9. embed_chunks (768d, L2 norm, batches)"| I["EmbeddingService -> Gemini API"]
    I -->|"10. upsert_embedded_chunks (UUIDv5)"| J["QdrantVectorStoreService -> Qdrant (document_chunks)"]
    F -->|"11. mark_indexed(active_ingestion_run_id)"| C
    F -->|"12. delete_other_runs (old vectors)"| J
    M["FastAPI lifespan Startup"] -->|"mark_stale_uploading / processing_as_failed"| C
```

- **Direct vs. Orchestrated Communication:** `documents.py` talks directly to `DocumentRepository`, `StorageService`, and `QdrantVectorStoreService` (for `DELETE`), and delegates full ingestion to `IngestionService`. Extraction, chunking, embedding, and Qdrant services never talk to PostgreSQL or each other directly.

---

## PART 3 – Complete File-by-File Explanation (Verified via `git status`)

### A. Database & Configuration
- **`backend/app/core/config.py`** *(Modified)* & **`backend/.env.example`** *(Modified)*:
  - Added `CHUNK_SIZE = 300`, `CHUNK_OVERLAP = 50`, `EMBEDDING_BATCH_SIZE = 20`, `QDRANT_UPSERT_BATCH_SIZE = 64`, `STALE_UPLOADING_TIMEOUT_MINUTES = 5`, `STALE_PROCESSING_TIMEOUT_MINUTES = 15`.
- **`backend/app/models/document.py`** *(Modified)*:
  - Added `active_ingestion_run_id` (nullable indexed `Uuid`), `processing_claim_id` (nullable `Uuid`), and `processing_heartbeat_at` (nullable timezone-aware `DateTime`).
- **`backend/app/schemas/document.py`** *(Modified)*:
  - Exposed `active_ingestion_run_id`, `processing_claim_id`, and `processing_heartbeat_at` on `DocumentResponse`, and added `DocumentDeleteResponse`.
- **`backend/app/database/session.py`** *(Existing, reused)*:
  - Provides `SessionLocal` (used by background tasks and startup recovery) and `get_db()` (request-scoped sessions).
- **Alembic Migrations** *(Created)*:
  - `backend/alembic/versions/ff972cd94c47_add_active_ingestion_run_id_and_.py`: Adds `active_ingestion_run_id`, `processing_heartbeat_at`, and index `ix_documents_active_ingestion_run_id`.
  - `backend/alembic/versions/dbd60b2f3154_add_processing_claim_id_to_documents.py`: Adds `processing_claim_id`.

### B. Repository Layer (`backend/app/repositories/document_repository.py`, *Modified*)
The **Repository Pattern** keeps all SQLAlchemy SQL/transaction logic in one place, separate from business logic.
- `create_uploading(..., processing_claim_id)`: Creates initial `uploading` row with the upload token.
- `mark_uploaded(..., expected_claim_id)`: Atomically transitions `uploading → uploaded` only if `processing_claim_id == expected_claim_id`, keeping the token for the background task.
- `claim_for_processing(..., allowed_statuses, required_current_claim_id, claim_id)`: Uses atomic SQL `UPDATE ... WHERE ... RETURNING id` to acquire a unique `processing_claim_id` and set `processing_heartbeat_at`.
- `update_processing_heartbeat(..., expected_claim_id)`: Refreshes `processing_heartbeat_at` only if `status == "processing"` and `processing_claim_id == expected_claim_id`.
- `mark_indexed(..., active_ingestion_run_id, expected_claim_id)`: Commits `page_count`, `chunk_count`, `active_ingestion_run_id`, `status="indexed"`, and clears `processing_claim_id` and `processing_heartbeat_at`.
- `mark_failed(..., clear_storage, expected_claim_id)`: Sets `status="failed"`, clears `processing_claim_id` & `processing_heartbeat_at`, and **preserves `active_ingestion_run_id`**.
- `mark_stale_processing_as_failed()` & `mark_stale_uploading_as_failed()`: Atomically recover interrupted jobs older than `15` min / `5` min.
- `delete(..., expected_claim_id)`: Conditionally deletes the PostgreSQL row only when `processing_claim_id` matches.

### C. Storage Layer (`backend/app/services/storage_service.py`, *Modified*)
- Uses a **private Supabase bucket** (`rag-documents-dev`) with `SUPABASE_SERVICE_ROLE_KEY` kept strictly on the backend.
- `upload_pdf(storage_path, file_bytes)`: Uploads to `documents/{document_id}/{sanitized_filename}`.
- `download_pdf(storage_path, bucket=None)` & `delete_pdf(storage_path, bucket=None)`: Support explicit per-document `bucket` selection (`_resolve_bucket()`), rejecting empty/whitespace buckets with `StorageServiceError`. `delete_pdf()` treats Supabase `remove()` returning `[]` as idempotent success while surfacing all exceptions.

### D. PDF Extraction & Chunking
- **`backend/app/services/pdf_extraction_service.py`** *(Created)*:
  - Uses PyMuPDF (`pymupdf.open(stream=pdf_bytes, filetype="pdf")`) inside a `with` block so resources always close.
  - Extracts 1-based pages, applies exact Phase 2.3 `clean_extracted_text()` (`text.replace("-\n", "")` and `" ".join(text.split())`), skips blank pages, and raises `PdfExtractionError` on empty/corrupt/textless PDFs.
- **`backend/app/services/chunking_service.py`** *(Created)*:
  - Uses `RecursiveCharacterTextSplitter(chunk_size=300, chunk_overlap=50, length_function=len)` and `split_documents()`.
  - Splits each page independently so text from different pages never mixes and every `TextChunk` preserves `document_id`, `filename`, `page_number`, `total_pages`, and sequential `chunk_index` (`0, 1, ...`).

### E. Embedding Service (`backend/app/services/embedding_service.py`, *Created*)
- Converts `TextChunk` items into `EmbeddedChunk(chunk, vector)` using `gemini-embedding-001`, `output_dimensionality=768`, and `task_type="RETRIEVAL_DOCUMENT"` (`RETRIEVAL_QUERY` is reserved for user queries in Phase 2.5).
- **Batching & Retries:** Processes batches of `EMBEDDING_BATCH_SIZE = 20`, retrying only failed batches on transient errors (`429`/`5xx`/timeouts) with exponential backoff (`1s, 2s, 4s`), failing immediately on permanent errors (`400`/`401`/`403`/`404`), redacting `GEMINI_API_KEY`, bounding client HTTP calls to `60s`, and calling `on_batch_complete()` after each batch.
- **L2 Normalization & Validation:** Rejects mismatched counts, wrong dimensions (`!= 768`), `NaN`, `+/-inf`, and zero-norm vectors via `l2_normalize()`.

### F. Qdrant Vector Database (`backend/app/services/qdrant_service.py`, *Modified*)
- `get_qdrant_client()` prefers `QDRANT_URL` (Cloud) over `QDRANT_HOST`/`QDRANT_PORT` (Local), redacting `QDRANT_API_KEY` from errors.
- `QdrantVectorStoreService.ensure_collection()` creates `document_chunks` (`768d`, `Distance.COSINE`) if missing, validates existing config (never deleting/recreating incompatible collections), and idempotently creates `KEYWORD` payload indexes on `document_id` and `ingestion_run_id`.
- `build_point_id()` creates deterministic UUIDv5 IDs from `f"{document_id}:{ingestion_run_id}:{chunk_index}"`.
- `upsert_embedded_chunks()` validates `768d` finite non-zero vectors, upserts in batches of `64` (`wait=True`) with `on_batch_complete`, and stores:
  ```json
  {
    "document_id": "<uuid>",
    "ingestion_run_id": "<uuid>",
    "filename": "lecture_3.pdf",
    "page_number": 1,
    "chunk_index": 0,
    "total_pages": 2,
    "text": "..."
  }
  ```
- Deletion methods: `delete_by_document_id()`, `delete_by_document_and_run()`, and `delete_other_runs(document_id, keep_ingestion_run_id=...)` (`must`: `document_id`, `must_not`: `ingestion_run_id`).

### G. Ingestion Orchestrator (`backend/app/services/ingestion_service.py`, *Created*)
`IngestionService.ingest_document(db, document_id, ingestion_run_id=..., already_claimed=False, expected_claim_id=...)`:
1. Verifies ownership (`already_claimed=True` checks `status=="processing"` & `processing_claim_id == expected_claim_id`; `already_claimed=False` atomically claims via `claim_for_processing`).
2. Downloads PDF from `claimed_doc.storage_bucket` / `storage_path` → refreshes heartbeat.
3. Extracts pages → refreshes heartbeat.
4. Chunks pages (`300/50`).
5. Embeds chunks (refreshing heartbeat after each batch and after embedding).
6. Upserts new run vectors to Qdrant (refreshing heartbeat after each batch and after upsert).
7. **Activates** `active_ingestion_run_id = run_id` in PostgreSQL via `mark_indexed(expected_claim_id=...)`.
8. **Only after DB activation:** calls `delete_other_runs(document_id, keep_ingestion_run_id=run_id)`.
- If steps 2–7 fail: cleans up only `(document_id, run_id)` and calls `mark_failed(expected_claim_id=...)`, preserving any previous `active_ingestion_run_id`.
- If step 8 fails: logs a warning and returns `cleanup_warning` while keeping `status="indexed"`.

---

## PART 4 – API Endpoints (`backend/app/api/routes/documents.py`, *Modified*)

| Endpoint | Codes | Purpose & Behaviour |
|---|---|---|
| `POST /api/admin/documents/upload` | `201`, `400`, `409`, `413`, `500`, `502` | Validates PDF, creates `uploading` row with `upload_token`, uploads to Storage, marks `uploaded`, queues `BackgroundTasks` (`already_claimed=False`), and returns **`201 Created`** (`status="uploaded"`) immediately so Phase 2.2 clients stay compatible. |
| `GET /api/admin/documents` | `200` | Lists all documents newest first. |
| `GET /api/admin/documents/{document_id}` | `200`, `404` | Returns current metadata and `status` (polled to track background ingestion). |
| `POST /api/admin/documents/{document_id}/reindex` | `202`, `404`, `409`, `500` | Atomically claims the document (`status="processing"`), returns **`202 Accepted`** (request accepted for background re-processing), and queues `BackgroundTasks` (`already_claimed=True`). |
| `DELETE /api/admin/documents/{document_id}` | `200`, `404`, `409`, `500`, `502` | Atomically claims (`uploaded`/`indexed`/`failed` only; `409` for `uploading`/`processing`), deletes Qdrant → checks ownership → deletes Storage → checks ownership → conditionally deletes PostgreSQL row. |

---

## PART 5 – Background Tasks & Application Lifecycle

- **Why `BackgroundTasks`?** Embedding + Qdrant calls can take seconds to minutes; returning `201`/`202` immediately keeps HTTP requests fast without requiring Redis or Celery.
- **Fresh `SessionLocal()`:** Request-scoped `db` closes as soon as the HTTP response is sent. `run_ingestion_background()` opens `db = session_factory()`, runs `ingest_document(db, ...)`, logs sanitized errors, and closes `db` in `finally`.
- **Scheduling Failure:** If `background_tasks.add_task()` raises, both `/upload` and `/reindex` immediately call `mark_failed(..., expected_claim_id=...)` and return `500` so rows never stay stuck.
- **Startup Recovery (`backend/app/main.py`, `lifespan`):** On boot, opens `SessionLocal()`, marks `uploading` rows older than `5` min and `processing` rows older than `15` min as `failed` (clearing `processing_claim_id`), logs recovered counts, catches DB errors if DB is unreachable, and closes `db` in `finally`.

---

## PART 6 – Concurrency, Reliability & Failure Handling

1. **Duplicate Processing:** Atomic SQL `UPDATE ... WHERE status IN (...)` ensures only 1 request can claim a document.
2. **Ownership (`processing_claim_id`):** Serves as both the upload-task token (`status="uploaded"`) and the active processing/delete claim ID (`status="processing"`).
3. **Stale Background Tasks:** Superseded `/upload`, `/reindex`, or `DELETE` tasks fail `processing_claim_id == expected_claim_id` and exit as `"skipped"`.
4. **Heartbeats:** Refreshed at stages and after every embedding/Qdrant batch so long active jobs are never falsely marked stale.
5. **Re-indexing Safety:** New vectors are upserted first and activated in PostgreSQL *before* `delete_other_runs()` removes old vectors.
6. **Old Vector Preservation:** Pre-activation failures preserve `active_ingestion_run_id` and old Qdrant points.
7. **Deletion Order (`Qdrant → Storage → PostgreSQL`):** Deleting PostgreSQL last ensures any external failure leaves the DB row intact (`status="failed"`) so `DELETE` can be retried; DB-delete failures use a fresh recovery session (`clear_storage=True`).
8. **Upload Rollback:** `StorageServiceError` triggers best-effort `delete_pdf` + `mark_failed(clear_storage=True)`; `mark_uploaded` ownership loss deletes Storage only if no active DB record references it (`409`).
9. **Timeouts:** `5` min for single-request `<= 20 MB` uploads; `15` min for multi-batch processing.

---

## PART 7 – Database and Storage Data Flow

| System | What We Store | Why We Store It |
|---|---|---|
| **PostgreSQL (Supabase)** | `id`, `filename`, `storage_bucket`, `storage_path`, `has_stored_file`, `page_count`, `chunk_count`, `status`, `active_ingestion_run_id`, `processing_claim_id`, `processing_heartbeat_at`, `error_message` | Durable metadata, atomic locking, and active version pointer. |
| **Supabase Storage** | Raw `.pdf` bytes at `documents/{document_id}/{filename}` | Private, durable source-of-truth binary file storage. |
| **Qdrant** | `768`-d L2-normalized vectors + payload (`document_id`, `ingestion_run_id`, `filename`, `page_number`, `chunk_index`, `total_pages`, `text`) | Fast Cosine similarity search with metadata filtering. |

---

## PART 8 – Testing & Verification

- **Backend Unit Tests:** **`101 passed, 6 warnings in 6.18s`** across:
  - `test_document_repository.py`, `test_pdf_extraction_and_chunking.py`, `test_embedding_service.py`, `test_qdrant_config.py`, `test_qdrant_vector_store.py`, `test_ingestion_service.py`, `test_storage_and_upload.py`, `test_document_routes_and_recovery.py`, `test_database_config.py`, `test_app_health.py`, `test_answer_evaluator.py`.
- **Live E2E Verification (Real Uvicorn + Supabase Dev + Local Qdrant + Gemini, `NO_PROXY=localhost,127.0.0.1`):**
  - Caught and fixed missing `CHUNK_SIZE=300` / `CHUNK_OVERLAP=50` in `backend/.env`.
  - **Stage A:** Preflight (`0` in-flight rows), Alembic `dbd60b2f3154 (head)`, PG/Qdrant/Storage/Gemini (`768d`, norm `1.0`) passed.
  - **Stage B:** `POST /upload` (`201`) → background `indexed` (`2` pages, `2` chunks, `run_1`, Storage byte match, `2` Qdrant points).
  - **Stage C:** `POST /reindex` (`202`) → `run_2` active, `0` `run_1` points left.
  - **Stage D:** Invalid (`400`), blank PDF (`failed`), pre-embedding failure preserved `run_2`.
  - **Stage E:** `DELETE` (`200`), repeat `DELETE` (`404`), Storage prefix empty, `0` Qdrant points.
  - **Stage F:** Isolated DB verified stale `uploading`/`processing` recovery and superseded task skipping.
  - **Stage G:** Confirmed `0` test docs, `0` Storage objects, `0` Qdrant points left.

---

## PART 9 – Important Design Decisions & Postponed Features

- **In Phase 2.4:** Supabase PG + Storage + Local Qdrant (`Qdrant Cloud` ready via `QDRANT_URL`), `gemini-embedding-001` (`768d`, Cosine), `300/50` chunking, `BackgroundTasks`, clean Repository/Service layers.
- **Postponed:** User retrieval/QA (`Phase 2.5`), hybrid search/reranking/LangGraph agents (`Phase 3`), authentication/RBAC (before public deploy), Docker/Redis/Celery, and OCR.

---

## PART 10 – Complete End-to-End Example (`Machine_Learning_Basics.pdf`)

1. Admin uploads `Machine_Learning_Basics.pdf` → API creates `uploading` row (`upload_token`), uploads PDF to `rag-documents-dev`, marks `uploaded`, queues `BackgroundTasks`, returns `201`.
2. Background task opens `SessionLocal()`, claims row (`processing_claim_id = claim_1`), downloads PDF, extracts pages, chunks (`300/50`), embeds (`768d` + L2 norm), upserts to Qdrant (`run_1`), activates `active_ingestion_run_id = run_1` (`status="indexed"`), deletes any older runs, closes DB.
3. **Failure cases:** Invalid file → `400`; textless PDF → `failed` (`"No extractable text"`); Gemini/Qdrant/DB failure → pre-activation cleanup of `new_run` + `mark_failed` preserving `old_run`; admin `/reindex` → new `run_2` swaps cleanly; admin `DELETE` during `processing` → `409 Conflict` until finished.

---

## PART 11 – What We Have Now and What Comes Next

- **Can do now:** Upload, store, extract, chunk, embed, index, re-index safely, delete cleanly, and recover stale jobs.
- **Cannot do yet:** Answer user questions or run similarity search. **Phase 2.5** will embed user queries with `RETRIEVAL_QUERY`, filter Qdrant by active `active_ingestion_run_id`s, and send Top-K chunks to Gemini to generate cited answers.

---

## PART 12 – Final Learning Summary

- **Recommended File Reading Order:** `config.py` → `models/document.py` & `schemas/document.py` → `document_repository.py` → `storage_service.py` → `pdf_extraction_service.py` → `chunking_service.py` → `embedding_service.py` → `qdrant_service.py` → `ingestion_service.py` → `api/routes/documents.py` → `main.py`.
- **30-Second Interview Pitch:** *"In Phase 2.4, I built an automated, fault-tolerant PDF ingestion pipeline in FastAPI. Uploads are stored in a private Supabase bucket and queued via `BackgroundTasks` using atomic PostgreSQL claim ownership (`processing_claim_id`) and batch heartbeats. Text is extracted per page, split into 300/50 chunks, embedded with Gemini (`768d`, L2-normalized), and upserted into Qdrant with deterministic UUIDv5 IDs using an `active_ingestion_run_id` pointer so re-indexing never loses existing searchable vectors."*
- **Self-Check Questions:**
  1. Why do we store `active_ingestion_run_id` in PostgreSQL before deleting old Qdrant vectors?
  2. Why does `run_ingestion_background` create its own `SessionLocal()` instead of reusing `get_db()`?
  3. How does `processing_claim_id` prevent a delayed upload task from running after a failed `DELETE`?
  4. Why did we add `on_batch_complete` heartbeats to embedding and Qdrant upserts?
  5. Why does `DELETE` run in the order `Qdrant → Storage → PostgreSQL`?
  *(Answers: 1. To guarantee old vectors remain intact and searchable if DB activation fails; 2. Request-scoped `db` closes when the HTTP response returns; 3. `DELETE` overwrites `processing_claim_id` and `mark_failed` clears it, so the upload task's atomic `WHERE status='uploaded' AND processing_claim_id=upload_token` fails; 4. So legitimate large multi-batch jobs >15m don't look stale to startup recovery; 5. So any external failure leaves the PostgreSQL row intact for safe retry.)*
