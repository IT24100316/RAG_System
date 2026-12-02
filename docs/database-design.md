# Database Design (Phase 1 Placeholder)

> **Phase 1 Status:** No application tables or Alembic migrations have been created yet. This document outlines the planned data boundary between **PostgreSQL** and **Qdrant** for upcoming phases.

---

## 1. Planned PostgreSQL Entities (Phase 2+)

When database models are introduced in `backend/app/models/`, the schema will cover:

1. **`users`** (Authentication phase)
   - Stores user accounts and roles (`admin` vs. `user`).
2. **`documents`** (Knowledge Base phase)
   - Tracks uploaded PDFs: `id` (UUID), `filename`, `storage_path`, `file_size`, `page_count`, `status` (`pending` / `indexed` / `failed`), `uploaded_by`, `created_at`.
3. **`document_chunks`** (Optional relational mirror / audit)
   - Maps chunk IDs, `document_id` (foreign key with cascade delete), `page_number`, `chunk_index`, and corresponding `qdrant_point_id`.
4. **`chat_sessions` & `chat_messages`** (Chat history phase)
   - Stores user conversations, assistant responses, and serialized citation references (`document_id`, `page_number`).

---

## 2. Planned Qdrant Collection Design

- **Collection Name:** Configured via `QDRANT_COLLECTION_NAME` (default: `document_chunks`).
- **Vector Size:** Configured via `QDRANT_VECTOR_SIZE` (default: `768`, matching Gemini embedding dimensions; verified during Phase 2 integration).
- **Distance Metric:** `Cosine` (configured via `QDRANT_DISTANCE_METRIC`).
- **Planned Point Payload Schema:**
  - `document_id` (string / UUID — indexed for fast deletion and filtering)
  - `filename` (string)
  - `page_number` (integer — for source citations)
  - `chunk_index` (integer)
  - `text` (string — retrieved chunk content)

---

## 3. Migration Workflow (Prepared in Phase 1)

Alembic is already initialized in `backend/alembic/` and wired to `backend/app/database/session.py` (`Base.metadata` and `DATABASE_URL`).
In Phase 2, adding ORM models and importing them into `alembic/env.py` will allow generating migrations cleanly via:

```powershell
alembic revision --autogenerate -m "create initial tables"
alembic upgrade head
```
