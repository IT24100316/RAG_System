# Phase 5 — Final Architecture & Revised Roadmap

**Project:** Advanced Agentic Text-based RAG System
**Branch:** `dev`
**Status:** Pre-Phase 5.4 Documentation Finalized (Phase 5.4 Not Yet Started)
**Last Updated:** 2026-12-08

> **Historical Context:** [PHASE_5_1_README.md](./PHASE_5_1_README.md) and [PHASE_5_2_README.md](./PHASE_5_2_README.md) record the original Python-centric Phase 5.1 concurrency design and Phase 5.2 authentication implementation prior to the Phase 0 migration. Both historical documents are preserved untouched. This document defines the **authoritative post-Phase-0 architecture** and revised Phase 5 roadmap after migrating public APIs, authentication, RBAC, and frontend integration to the **React → Node.js API Gateway → Python FastAPI AI Backend** stack.

---

## A. Final System Architecture

The application uses a strict three-tier architecture:

```mermaid
flowchart LR
    User["User / Admin (Browser)"]
    FE["Frontend (React 19 + Vite + Tailwind)\nfrontend/"]
    Node["Node.js API Gateway (Express + TS + Prisma)\nbackend/node-api/"]
    Py["Python AI Backend (FastAPI + SQLAlchemy)\nbackend/python-ai/"]
    PG[("PostgreSQL (Supabase)")]
    QD[("Qdrant Vector DB")]
    SB[("Supabase Storage (PDFs)")]
    LLM["Google Gemini LLM & Embeddings"]

    User --> FE
    FE -->|"Public REST + Bearer JWT\n(:8000 /api/*)"| Node
    Node -->|"Internal HTTP + X-Internal-API-Key\n(:8001 /internal/*)"| Py
    Node -->|"Prisma\n(users, read documents, future conversations/messages)"| PG
    Py -->|"SQLAlchemy\n(document lifecycle & active run filtering)"| PG
    Py -->|"Vector search & upserts"| QD
    Py -->|"PDF storage"| SB
    Py -->|"Generation & embeddings"| LLM
```

### Layer Responsibilities

#### 1. Frontend — React (`frontend/`)
- **Implemented:**
  - React 19 + React Router 7 + Tailwind CSS UI (`src/App.jsx`, `src/pages/`).
  - Authentication state & startup `/api/auth/me` hydration (`src/context/AuthContext.jsx`, `src/context/authController.js`, `src/utils/tokenStorage.js`).
  - Shared API client with automatic Bearer token injection and deduplicated `401` session-expiration handling (`src/api/client.js`).
  - `Login.jsx`, `Register.jsx`, `ProtectedRoute.jsx`, `RequireAdmin.jsx`, and `GuestRoute.jsx`.
  - `Home.jsx` aggregated 4-service health dashboard (`src/api/health.js`, `src/utils/healthHelpers.js`).
  - `AdminDashboard.jsx` PDF upload, listing, reindex, delete, polling, and `401`/`403`/`504` handling (`src/api/documents.js`, `src/utils/documentHelpers.js`).
  - `UserChat.jsx` Basic RAG and Agentic RAG query modes with citation inspection (`src/api/chat.js`, `src/utils/chatHelpers.js`).
- **Planned (Task 5.12B):**
  - Persistent conversation list sidebar, conversation creation/selection/deletion, persisted message history loading, and `409 Conflict` / `processing` / `failed` turn UI.

#### 2. Node.js API Gateway (`backend/node-api/`)
- **Implemented:**
  - Sole public API entry point (`http://127.0.0.1:8000/api/*`).
  - Public authentication (`/api/auth/register`, `/api/auth/login`, `/api/auth/me`), Argon2id password hashing, HS256 JWT issuance, and `npm run create-admin` CLI (`src/modules/auth/`, `src/cli/createAdmin.ts`).
  - Database-backed JWT authentication and role-based authorization (`authenticate`, `requireAdmin` in `src/middleware/auth.middleware.ts`).
  - Prisma PostgreSQL access (`src/lib/prisma.ts`, `prisma/schema.prisma`).
  - Public document read/mutation gateway (`/api/admin/documents*`), Basic/Agentic chat gateway (`/api/chat/query`, `/api/agent/query`), and aggregated health endpoint (`GET /api/health`).
  - Authenticated internal communication with Python via `PythonAiClient` (`X-Internal-API-Key` header, timeout handling, and secret redaction).
- **Planned (Tasks 5.4 – 5.6, 5.10, 5.11):**
  - `conversations` and `messages` persistence and schema migrations via Prisma.
  - Atomic conversation locking, heartbeat renewal, stale claim recovery, fencing, and monotonic `sequence_number` allocation.
  - Conversation public APIs (`/api/conversations*`) and `MemoryService` context building (`summary_text` + recent complete turns).
  - Fenced persistence of assistant replies and LLM-generated summaries.

#### 3. Python AI Backend — FastAPI (`backend/python-ai/`)
- **Implemented:**
  - Phase 1–4 RAG pipeline (`RAGQueryService`) and Agentic RAG orchestrator (`MainAgent`: `QueryUnderstandingComponent`, `PlannerComponent`, `FullRAGTool`, `AnswerEvaluator`).
  - Google Gemini LLM and embedding integrations.
  - PDF extraction, chunking, ingestion lifecycle (`IngestionService`), Supabase Storage integration, and Qdrant vector operations (`document_chunks`).
  - Internal API routes protected by `X-Internal-API-Key` (`app/core/internal_auth.py`):
    - `POST /internal/chat/query` and `POST /internal/agent/query` (`app/api/routes/internal_ai.py`)
    - `POST /internal/documents/upload`, `POST /internal/documents/{document_id}/reindex`, `DELETE /internal/documents/{document_id}` (`app/api/routes/internal_documents.py`)
    - `GET /internal/health` (`app/api/routes/internal_ai.py`)
- **Planned (Tasks 5.7 – 5.11):**
  - Context-aware `QueryUnderstandingComponent`, `FullRAGTool` / `RAGQueryService`, `AnswerEvaluator`, and `MainAgent` accepting optional `conversation_context` (while preserving stateless Phase 1–4 execution).
  - Stateless internal summary generation endpoint (e.g., `POST /internal/memory/summarize`) returning summary text to Node.js without writing to `conversations` or `messages`.

---

## B. Database Ownership

PostgreSQL is shared between Node.js (Prisma) and Python (SQLAlchemy), with strict single-writer ownership per table:

| Table | Authoritative Owner | Node.js (Prisma) Role | Python (SQLAlchemy) Role |
| :--- | :--- | :--- | :--- |
| `users` | **Node.js / Prisma** | Full CRUD, auth, RBAC (`User` model) | None (removed in Pre-Phase 5.4 Task 3) |
| `documents` | **Python / SQLAlchemy** | Read-only listing/detail (`Document` model) | Full ingestion lifecycle writes (`Document`, `DocumentRepository`) & active-run filtering |
| `alembic_version` | **Legacy Alembic History** | Tracked read-only (`AlembicVersion` model in `schema.prisma`) | Historical Alembic revision marker (`fd1bfc96d1bd`) |
| `conversations` *(Planned 5.4)* | **Node.js / Prisma** | Schema migration, CRUD, locking, heartbeat, fencing, summary watermark updates | **Must not** read/write `conversations` directly |
| `messages` *(Planned 5.4)* | **Node.js / Prisma** | Schema migration, `sequence_number` allocation, `turn_status`, `request_id`, persistence | **Must not** read/write `messages` directly |

### Migration Policy
- **Prisma (`backend/node-api/prisma/`)** owns all new schema migrations starting in Phase 5.4 (`conversations` and `messages`).
- **Alembic (`backend/python-ai/alembic/`)** retains all four historical migration files (`9ea3a451aaa4`, `ff972cd94c47`, `dbd60b2f3154`, `fd1bfc96d1bd`), `alembic.ini`, `alembic/env.py`, and `alembic_version`.
- Do **not** delete historical Alembic records, and do **not** create duplicate Prisma migrations for existing `users` or `documents` tables (already baselined in `prisma/migrations/0_init/migration.sql`).

---

## C. Python Legacy Authentication Cleanup

Completed in **Pre-Phase 5.4 Task 3** after verifying all public auth, JWT, Argon2id, RBAC, and `createAdmin` responsibilities are owned and tested in Node.js:

- **Removed redundant Python implementation:**
  - `app/models/user.py`
  - `app/repositories/user_repository.py`
  - `app/core/security.py`
  - `app/api/routes/auth.py`
  - `app/schemas/auth.py`
  - `app/scripts/create_admin.py`
- **Removed obsolete Python auth unit tests:**
  - `tests/unit/test_user_model.py`, `test_security.py`, `test_auth_registration.py`, `test_auth_login.py`, `test_auth_dependencies.py`, `test_create_admin.py`.
- **Updated:**
  - `app/main.py` (unmounted `auth_router`) and `app/models/__init__.py` (removed `User` and `UserRole` exports).
  - `backend/node-api/tests/auth.password.test.ts` (updated Node → Python `pwdlib` cross-runtime check to use `pwdlib.PasswordHash` directly).
- **Preserved:**
  - `app/core/internal_auth.py` (`X-Internal-API-Key` verification for `/internal/*`).
  - Complete Node.js authentication and RBAC test suites (`auth.routes.test.ts`, `auth.jwt.test.ts`, `auth.password.test.ts`, `createAdmin.cli.test.ts`).

---

## D. Why Python Database Components Remain

Python's database layer is **not** redundant for AI and document operations and **must remain**:

| Component | Active Purpose |
| :--- | :--- |
| `app/database/session.py` | Provides SQLAlchemy `engine`, `SessionLocal`, `get_db()`, `Base`, and `check_database_connection()` used by `/internal/health`, `/internal/chat/query`, `/internal/agent/query`, `/internal/documents/*`, and startup stale-document recovery (`app/main.py`). |
| `app/models/document.py` | Defines `Document` ORM mapping and `DocumentStatus` lifecycle enum (`uploading`, `uploaded`, `processing`, `indexed`, `failed`). |
| `app/repositories/document_repository.py` | Executes atomic document claims (`claim_for_processing`), heartbeats, `mark_indexed`, `mark_failed`, `delete`, `list_active_ingestion_runs` (used by `RAGQueryService` to filter Qdrant retrieval), and startup stale recovery. |
| `app/models/__init__.py` | Exports `Document` and `DocumentStatus` cleanly for `app` modules and `alembic/env.py`. |
| `alembic.ini`, `alembic/env.py`, `alembic/versions/*` | Preserves historical schema lineage (`documents` and legacy `users` migrations) matching `alembic_version`. |

*(Note: Legacy public route files `app/api/routes/documents.py`, `chat.py`, and `agent.py` are also preserved for now because active internal routes import shared `execute_*` helpers and dependency factories from them.)*

---

## E. Approved Phase 5 Architecture Decisions

1. **Migration Ownership:** Prisma owns new `conversations` and `messages` migrations. Existing `users`, `documents`, and Alembic history (`alembic_version` + `alembic/versions/*`) must be preserved unchanged.
2. **Concurrency & Persistence Ownership:** Node.js owns conversation claims/locks, heartbeat renewal, stale claim recovery, fencing, `sequence_number` allocation, and message/summary persistence. Python executes stateless AI operations only and does not directly write `conversations` or `messages` records.
3. **Stateless Endpoint Compatibility:** Existing stateless endpoints remain available:
   - `POST /api/chat/query`
   - `POST /api/agent/query`
   Conversation-aware APIs will be added separately for persistent chat history and memory.

---

## F. Phase 5.1 Concurrency Design (Preserved Guarantees)

All Phase 5.1 concurrency guarantees from [PHASE_5_1_README.md](./PHASE_5_1_README.md) remain **unchanged** and will be enforced by Node.js + Prisma in Tasks `5.4`–`5.10`:

1. **Lease & Heartbeat:** `conversations.active_request_id` (nullable UUID) + `conversations.processing_heartbeat_at` (nullable `Timestamptz`) with configurable `CONVERSATION_LOCK_TIMEOUT_MINUTES`.
   - **Why timer-only heartbeat is insufficient without DB ownership checks:** A periodic timer running in Node while Python executes `MainAgent` can fail or lag, or a slow request can be superseded after its lease expires. Every heartbeat update **must** be conditioned in SQL on `WHERE id = :cid AND active_request_id = :claim_id`, checking `rowcount == 1`. If `rowcount == 0`, ownership was lost and the request aborts before persisting further work.
2. **Atomic Claim Before User Message:** Short committed update claiming `active_request_id = :claim_id` when `active_request_id IS NULL OR processing_heartbeat_at < :stale_cutoff`. Returns `404` if missing/unowned, or `409 Conflict` if held by another active lease (preventing orphaned user messages).
3. **Stale Claim Recovery:** When taking over an expired lease, the recovering transaction records `previous_request_id` and marks **only** that interrupted request's incomplete user message (`conversation_id = cid AND request_id = previous_request_id AND role = 'user' AND turn_status = 'processing'`) as `turn_status = 'failed'`.
4. **Conditional Release (`finally`):** Releases lock only when `WHERE id = :cid AND active_request_id = :claim_id`, ensuring a stale request never clears a newer request's lock.
5. **Fencing Before Assistant & Summary Writes:** Locks the `conversations` row (`FOR UPDATE`) inside the write transaction and verifies `active_request_id == claim_id` before inserting the assistant message or updating `(summary_text, summarized_until_message_id)`.
6. **Monotonic `sequence_number` & Unique Constraint:** Allocated under parent row lock (`COALESCE(MAX(sequence_number), 0) + 1`) with `UNIQUE (conversation_id, sequence_number)`.
7. **Turn Statuses & Pairing:** `messages.turn_status` (`"processing" | "completed" | "failed"`), `messages.request_id` (indexed UUID), and `messages.reply_to_message_id` (nullable UUID linking assistant reply to user message).
8. **Complete-Turn-Only Memory & Summarization:** Only complete `(user, assistant)` pairs (`turn_status = "completed"`) contribute to `MemoryService` context windows and summary generation. `summarized_until_message_id` advances atomically with `summary_text` under `active_request_id == claim_id` fencing.

---

## G. Revised Phase 5 Roadmap

- **Phase 5.1** *(Concurrency & Memory Design)* — **Completed (Design Spec)**
- **Phase 5.2** *(Users, Auth & JWT)* — **Completed through Node.js migration (Phase 0)**
- **Phase 5.3** *(RBAC & Endpoint Protection)* — **Completed through Node.js RBAC & Python internal auth (Phase 0)**

| Phase | Responsibility | Status |
| :--- | :--- | :--- |
| **5.4** | Conversation & Message Persistence — Node + Prisma (`conversations`, `messages`, atomic claim, heartbeat, stale recovery, fencing, `sequence_number`) | **Not Started** |
| **5.5** | Conversation Public APIs — Node (`GET/POST/DELETE /api/conversations*`, `POST /api/conversations/:id/messages`) | **Not Started** |
| **5.6** | Memory Context Builder — Node (`MemoryService.buildContext()` using `sequence_number` & complete-turn-only pairing) | **Not Started** |
| **5.7** | Context-Aware QueryUnderstanding — Python (optional `conversation_context`) | **Not Started** |
| **5.8** | Context-Aware FullRAGTool / `RAGQueryService` — Python | **Not Started** |
| **5.9** | Context-Aware AnswerEvaluator — Python | **Not Started** |
| **5.10** | Summary Memory Generation — Python stateless `POST /internal/memory/summarize` + Node fenced `(summary_text, summarized_until_message_id)` persistence | **Not Started** |
| **5.11** | `MainAgent` and internal query integration (`POST /internal/agent/query`, `POST /internal/chat/query`, Node conversation orchestration) | **Not Started** |
| **5.12B** | Frontend Conversation History UI (`UserChat.jsx` conversation sidebar, persistence loading, `409` / `processing` / `failed` states) | **Not Started** |
| **5.13** | End-to-End Verification (concurrency races, memory/summarization, Phase 1–4 RAG regression, browser E2E) | **Not Started** |

---

## H. Current Project Status

- **Phase 0 Migration:** **Completed** (checkpoints `3958cf5` through `7e2a5dc` on `dev`, plus Task 0.6.17 health-timeout fix).
- **Phase 1–4 RAG & Agentic RAG:** **Preserved as completed.**
- **Pre-Phase 5.4 Task 1** *(Git & State Verification)*: **Completed.**
- **Pre-Phase 5.4 Task 2** *(Python DB Responsibility Audit)*: **Completed.**
- **Pre-Phase 5.4 Task 3** *(Python Legacy Auth Cleanup)*: **Completed.**
  - Automated verification after Task 3: Python unit tests **209/209 passed**, Node tests **73/73 passed** (**282/282 combined**), plus Node `typecheck` and production `build` passed. *(These are automated unit/mocked test and build results, not live multi-server E2E verification.)*
- **Pre-Phase 5.4 Task 4** *(Architecture Documentation Finalization)*: **Completed (this document).**
- **Pre-Phase 5.4 Task 5** *(Final Verification & Git Closeout)*: **Pending.**
- **Phase 5.4:** **Not started.**
