# Phase 5 — Final Architecture & Revised Roadmap

**Project:** Advanced Agentic Text-based RAG System
**Branch:** `dev`
**Status:** Phase 5.4–5.13 Completed (Agentic RAG Conversation Lifecycle, Multi-Turn Context, Fenced Persistence, Rolling Summary, Frontend Conversation History UI & End-to-End Verification Completed)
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
    Node -->|"Prisma\n(users, read documents, conversations/messages)"| PG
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
  - `/chat` (`UserChat.jsx`) uses persistent Agentic-RAG-only conversation APIs (`POST /api/conversations/:conversationId/messages`) with citation inspection (`src/api/conversations.js`, `src/utils/chatHelpers.js`); Basic RAG is not offered as a conversational UI mode. Existing stateless Basic RAG and Agentic RAG APIs (`POST /api/chat/query`, `POST /api/agent/query`) remain preserved independently, and Agentic RAG uses the existing `FullRAGTool` and shared `RAGQueryService` retrieval engine.
  - Persistent conversation list sidebar (`Today` / `Yesterday` / `Earlier` grouping, initial-letter avatars, accessible delete confirmation), conversation creation/selection/deletion, persisted message history loading, conditional `Source References` panel/sheet, `409 Conflict` / `processing` / `failed` turn UI, and cohesive light-theme UI across `Home`, `Login`, `Register`, `UserChat`, and `AdminDashboard` (`src/api/conversations.js`, `src/utils/conversationController.js`, `src/components/ConversationSidebar.jsx`, `src/pages/UserChat.jsx`).

#### 2. Node.js API Gateway (`backend/node-api/`)
- **Implemented:**
  - Sole public API entry point (`http://127.0.0.1:8000/api/*`).
  - Public authentication (`/api/auth/register`, `/api/auth/login`, `/api/auth/me`), Argon2id password hashing, HS256 JWT issuance, and `npm run create-admin` CLI (`src/modules/auth/`, `src/scripts/createAdmin.ts`).
  - Database-backed JWT authentication and role-based authorization (`authenticate`, `requireAdmin` in `src/middleware/auth.middleware.ts`).
  - Prisma PostgreSQL access (`src/lib/prisma.ts`, `prisma/schema.prisma`).
  - Public document read/mutation gateway (`/api/admin/documents*`), Basic/Agentic chat gateway (`/api/chat/query`, `/api/agent/query`), and aggregated health endpoint (`GET /api/health`).
  - Authenticated internal communication with Python via `PythonAiClient` (`X-Internal-API-Key` header, timeout handling, and secret redaction).
  - `conversations` and `messages` Prisma persistence and schema migrations (`prisma/migrations/20261208062500_add_conversations_and_messages/`).
  - Atomic conversation locking (`active_request_id`, `processing_heartbeat_at`), heartbeat renewal, stale claim recovery, fencing, conditional release, and monotonic `sequence_number` allocation (`src/modules/conversations/conversation.repository.ts`).
  - Conversation CRUD public APIs (`POST/GET /api/conversations`, `GET/PATCH/DELETE /api/conversations/:conversationId` in `src/modules/conversations/conversation.routes.ts`, `conversation.service.ts`, `conversation.schemas.ts`).
  - `MemoryService.buildContext()` and `MemoryService.getSummarizableTurns()` (`summary_text`, `summarized_until_message_id` watermark resolution, and latest `MEMORY_RECENT_TURNS_LIMIT` complete turns in `src/modules/conversations/memory.service.ts`).
  - `SummaryService` orchestration, `PythonAiClient.summarizeConversation()`, and atomic fenced summary/watermark persistence via `PrismaConversationRepository.updateSummaryIfFenced()` (`src/modules/conversations/summary.service.ts`, `src/lib/pythonAiClient.ts`, `src/modules/conversations/conversation.repository.ts`) (`5.10`).
  - Complete Agentic-RAG-only conversational message lifecycle (`POST /api/conversations/:conversationId/messages`), `PythonAiClient.queryAgent()` (`camelCase` → `snake_case`), `persistFencedUserMessage()`, `markUserMessageFailedIfFenced()`, bounded heartbeat settling, and best-effort rolling summary trigger (`5.11`).

#### 3. Python AI Backend — FastAPI (`backend/python-ai/`)
- **Implemented:**
  - Phase 1–4 RAG pipeline (`RAGQueryService`) and Agentic RAG orchestrator (`MainAgent`: `QueryUnderstandingComponent`, `PlannerComponent`, `FullRAGTool`, `AnswerEvaluator`).
  - Google Gemini LLM and embedding integrations.
  - PDF extraction, chunking, ingestion lifecycle (`IngestionService`), Supabase Storage integration, and Qdrant vector operations (`document_chunks`).
  - Internal API routes protected by `X-Internal-API-Key` (`app/core/internal_auth.py`):
    - `POST /internal/chat/query` and `POST /internal/agent/query` (`app/api/routes/internal_ai.py`)
    - `POST /internal/documents/upload`, `POST /internal/documents/{document_id}/reindex`, `DELETE /internal/documents/{document_id}` (`app/api/routes/internal_documents.py`)
    - `GET /internal/health` (`app/api/routes/internal_ai.py`)
  - Context-aware `QueryUnderstandingComponent` with optional `conversation_context` (`app/schemas/memory.py`, `app/agents/query_understanding.py`, preserving stateless behavior when omitted) (`5.7`).
  - Context-aware shared RAG pipeline (`FullRAGTool`, `RAGQueryService`, `LLMService`) accepting optional `conversation_context` for answer generation while keeping Qdrant retrieval strictly on the standalone query and grounding facts/citations in retrieved PDFs (`5.8`).
  - Improved `AnswerEvaluator` (`app/agents/evaluator.py`) evaluating relevance and completeness against resolved `executed_query` while retaining `original_question` for traceability and preserving strict `retrieved_chunks` PDF grounding (`5.9`).
  - Stateless conversation summary generation (`POST /internal/memory/summarize` in `app/api/routes/internal_ai.py`, `app/schemas/memory.py`, and `LLMService.summarize_conversation()` in `app/services/llm_service.py`) returning `summary_text` to Node.js without writing to `conversations` or `messages` (`5.10`).
  - Context-aware `MainAgent.run()` and `AgentQueryRequest` (`app/agents/main_agent.py`, `app/schemas/agent.py`, `app/api/routes/agent.py`) accepting optional `conversation_context` and forwarding it to `QueryUnderstandingComponent` and `FullRAGTool` (`RAGQueryService`), while preserving stateless Phase 1–4 execution (`5.11`).

---

## B. Database Ownership

PostgreSQL is shared between Node.js (Prisma) and Python (SQLAlchemy), with strict single-writer ownership per table:

| Table | Authoritative Owner | Node.js (Prisma) Role | Python (SQLAlchemy) Role |
| :--- | :--- | :--- | :--- |
| `users` | **Node.js / Prisma** | Full CRUD, auth, RBAC (`User` model) | None (removed in Pre-Phase 5.4 Task 3) |
| `documents` | **Python / SQLAlchemy** | Read-only listing/detail (`Document` model) | Full ingestion lifecycle writes (`Document`, `DocumentRepository`) & active-run filtering |
| `alembic_version` | **Legacy Alembic History** | Tracked read-only (`AlembicVersion` model in `schema.prisma`) | Historical Alembic revision marker (`fd1bfc96d1bd`) |
| `conversations` *(Implemented 5.4)* | **Node.js / Prisma** | Schema migration, CRUD, locking, heartbeat, fencing, summary watermark updates | **Must not** read/write `conversations` directly |
| `messages` *(Implemented 5.4)* | **Node.js / Prisma** | Schema migration, `sequence_number` allocation, `turn_status`, `request_id`, persistence | **Must not** read/write `messages` directly |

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
9. **Explicit `updated_at` in Raw SQL Updates:** Because Prisma's `@updatedAt` only runs on Prisma Client `.update()` calls (and no PostgreSQL `ON UPDATE` trigger is used), every raw SQL `UPDATE` that modifies a `conversations` row in Task `5.4.3+` **must** explicitly set `updated_at = NOW()`.

---

## G. Revised Phase 5 Roadmap

- **Phase 5.1** *(Concurrency & Memory Design)* — **Completed (Design Spec)**
- **Phase 5.2** *(Users, Auth & JWT)* — **Completed through Node.js migration (Phase 0)**
- **Phase 5.3** *(RBAC & Endpoint Protection)* — **Completed through Node.js RBAC & Python internal auth (Phase 0)**

| Phase | Responsibility | Status |
| :--- | :--- | :--- |
| **5.4** | Conversation & Message Persistence — Node + Prisma (`conversations`, `messages`, atomic claim, heartbeat, stale recovery, fencing, `sequence_number`) | **Completed** *(Migration applied, repository & concurrency control verified with unit + real PostgreSQL integration tests)* |
| **5.5** | Conversation Public APIs — Node (`POST/GET /api/conversations`, `GET/PATCH/DELETE /api/conversations/:conversationId`, `sendMessageSchema`; `POST /api/conversations/:conversationId/messages` deferred to **5.11**) | **Completed** *(CRUD APIs)* |
| **5.6** | Memory Context Builder — Node (`MemoryService.buildContext()` using `sequence_number` & complete-turn-only pairing) | **Completed** *(Implemented `listMessagesAfterSequence`, `MEMORY_RECENT_TURNS_LIMIT=6`, `MemoryService`, and unit tests)* |
| **5.7** | Context-Aware QueryUnderstanding — Python (optional `conversation_context`) | **Completed** *(Implemented `app/schemas/memory.py`, optional `conversation_context` in `QueryUnderstandingComponent`, and unit tests; 216/216 Python unit tests passed)* |
| **5.8** | Context-Aware FullRAGTool / `RAGQueryService` — Python | **Completed** *(Optional `conversation_context` in `FullRAGTool`, `RAGQueryService`, and `LLMService`; Qdrant retrieval unchanged; 219/219 Python unit tests passed)* |
| **5.9** | AnswerEvaluator Review & Improvement — Python (audit PDF evidence grounding, empty-evidence abstention, and retry rules) | **Completed** *(Evaluates relevance/completeness against resolved `executed_query`; preserves `retrieved_chunks` grounding; 33/33 focused & 221/221 Python unit tests passed)* |
| **5.10** | Summary Memory Generation — Python stateless `POST /internal/memory/summarize` + Node fenced `(summary_text, summarized_until_message_id)` persistence | **Completed** *(See [PHASE_5_10_README.md](./PHASE_5_10_README.md); 157/157 non-DB Node tests passed + 6/6 opted-in real PostgreSQL integration tests passed)* |
| **5.11** | `MainAgent` context integration + `POST /api/conversations/:conversationId/messages` complete Agentic-RAG-only lifecycle (claim, fenced `processing` user turn, `MemoryService` context, bounded heartbeat, `POST /internal/agent/query` via `FullRAGTool`/`RAGQueryService`, fenced assistant persistence + user completion, fenced failure marking, best-effort rolling summary, conditional release) | **Completed** *(See [PHASE_5_11_README.md](./PHASE_5_11_README.md); 175/175 non-DB Node tests, 230/230 Python unit tests, 7/7 real PostgreSQL tests, live Agentic RAG E2E & live 8-turn Gemini rolling summary passed)* |
| **5.12B** | Frontend Conversation History UI (`UserChat.jsx` conversation sidebar, persistence loading, `409` / `processing` / `failed` states, light-theme redesign & live/browser verification) | **Completed** *(See [PHASE_5_12B_README.md](./PHASE_5_12B_README.md); 61/61 frontend tests, production build, live `/chat` E2E & Chrome desktop/mobile verification passed)* |
| **5.13** | End-to-End Verification (concurrency races, memory/summarization, Phase 1–4 RAG regression, browser E2E) | **Completed** *(See [PHASE_5_13_README.md](./PHASE_5_13_README.md); `466` passed / `7` skipped in default automated suite, `7/7` real PostgreSQL concurrency tests passed separately; live stateless RAG, multi-turn `/chat` browser E2E, and live authorized Admin UI verification PASSED)* |

---

## H. Current Project Status

- **Phase 0 Migration:** **Completed** (checkpoints `3958cf5` through `7e2a5dc` on `dev`, plus Task 0.6.17 health-timeout fix).
- **Phase 1–4 RAG & Agentic RAG:** **Preserved as completed.**
- **Pre-Phase 5.4 Task 1** *(Git & State Verification)*: **Completed.**
- **Pre-Phase 5.4 Task 2** *(Python DB Responsibility Audit)*: **Completed.**
- **Pre-Phase 5.4 Task 3** *(Python Legacy Auth Cleanup)*: **Completed.**
  - Automated verification after Task 3: Python unit tests **209/209 passed**, Node tests **73/73 passed** (**282/282 combined**), plus Node `typecheck` and production `build` passed. *(These are automated unit/mocked test and build results, not live multi-server E2E verification.)*
- **Pre-Phase 5.4 Task 4** *(Architecture Documentation Finalization)*: **Completed (this document).**
- **Pre-Phase 5.4 Task 5** *(Final Verification & Git Closeout)*: **Completed** (commit `e703aa4` pushed to `origin/dev`).
- **Phase 5.4:** **Completed** — Task 5.4.1 (audit), Task 5.4.2 (Prisma schema + migration `20261208062500_add_conversations_and_messages` applied), Task 5.4.3 (conversation & message repository), and Task 5.4.4 (atomic claim, heartbeat, stale recovery, fencing, conditional release, and 5/5 real PostgreSQL concurrency integration tests).
- **Phase 5.5:** **Completed (Conversation CRUD APIs)**
  - **Task 5.5.1** *(Architecture & Implementation Planning Audit)*: **Completed.**
  - **Task 5.5.2** *(Zod Schemas, DTOs & `ConversationService`)*: **Completed.**
  - **Task 5.5.3** *(Conversation CRUD Routes & `app.ts` Wiring)*: **Completed** (`POST/GET /api/conversations`, `GET/PATCH/DELETE /api/conversations/:conversationId`).
  - **Task 5.5.4** *(Send-Message Lifecycle Design Audit)*: **Completed** — approved **Option A** deferring `POST /api/conversations/:conversationId/messages` to **Phase 5.11** so the complete lifecycle (claim, `processing` user turn, memory context, context-aware Python AI, heartbeat, fenced assistant/failure persistence, conditional release, and retry/duplicate handling) lands together without leaving orphaned `processing` messages.
  - **Task 5.5.5** *(Final Documentation & Closeout)*: **Completed.**
- **Phase 5.6:** **Completed (Memory Context Builder)**
  - **Task 5.6.1** *(Architecture Audit)*: **Completed.**
  - **Task 5.6.2** *(Post-Watermark Repository Query & `MEMORY_RECENT_TURNS_LIMIT=6` Config)*: **Completed.**
  - **Task 5.6.3** *(`MemoryService.buildContext()` & Unit Tests)*: **Completed.**
  - **Task 5.6.4** *(Final Verification & Documentation Closeout)*: **Completed.**
- **Phase 5.7:** **Completed (Context-Aware QueryUnderstanding)**
  - **Task 5.7.1** *(Read-Only Architecture & Implementation Audit)*: **Completed.**
  - **Task 5.7.2** *(`app/schemas/memory.py` & Context-Aware `QueryUnderstandingComponent`)*: **Completed.**
  - **Task 5.7.3** *(Context-Aware `QueryUnderstandingComponent` Unit Tests)*: **Completed** (`13/13` passed; `216/216` Python unit tests passed).
  - **Task 5.7.4** *(Documentation Closeout)*: **Completed.**
- **Phase 5.8:** **Completed (Context-Aware `FullRAGTool`, `RAGQueryService` & `LLMService`)**
  - **Task 5.8.1** *(Read-Only Architecture & Implementation Audit)*: **Completed.**
  - **Task 5.8.2** *(Context-Aware `FullRAGTool`, `RAGQueryService`, `LLMService` & Unit Tests)*: **Completed** (`21/21` focused tests; `219/219` Python unit tests passed).
  - **Task 5.8.3** *(Final Verification & Documentation Closeout)*: **Completed.**
- **Phase 5.9:** **Completed (`AnswerEvaluator` Review & Improvement)**
  - **Task 5.9.1** *(Read-Only Audit)*: **Completed.**
  - **Task 5.9.2** *(`AnswerEvaluator` Resolved-Query Improvement & Unit Tests)*: **Completed** (`33/33` focused tests; `221/221` Python unit tests passed).
  - **Task 5.9.3** *(Final Verification & Documentation Closeout)*: **Completed.**
- **Phase 5.10:** **Completed (Summary Memory Generation)** — See [PHASE_5_10_README.md](./PHASE_5_10_README.md).
  - **Task 5.10.1** *(Read-Only Architecture & Implementation Audit)*: **Completed.**
  - **Task 5.10.2** *(Python Stateless Summary Generation — `POST /internal/memory/summarize`, `SummarizeMemoryRequest`/`Response`, `LLMService.summarize_conversation()`)*: **Completed.**
  - **Task 5.10.3** *(Node.js Summarizable Turns Selection — `MemoryService.getSummarizableTurns()`)*: **Completed.**
  - **Task 5.10.4** *(Node.js Summary Orchestration & Fenced Persistence — `SummaryService`, `PythonAiClient.summarizeConversation()`, `updateSummaryIfFenced()`)*: **Completed.**
  - **Task 5.10.5** *(Summary Orchestration Integration Tests, Opted-In Real PostgreSQL Verification & Regression)*: **Completed** (`17/18` Node test files passed / `157 passed, 6 skipped` in default `npm test`; `6/6` passed in explicitly opted-in Supabase dev PostgreSQL run).
  - **Task 5.10.6** *(Documentation Closeout — `PHASE_5_10_README.md` & Roadmap Update)*: **Completed.**
- **Phase 5.11:** **Completed (Agentic RAG Conversation Lifecycle Integration)** — See [PHASE_5_11_README.md](./PHASE_5_11_README.md).
  - **Task 5.11.1** *(Read-Only Architecture & Implementation Audit — Agentic-RAG-Only Conversational Decision)*: **Completed.**
  - **Task 5.11.2** *(Python `MainAgent.run()`, `AgentQueryRequest`, and `/internal/agent/query` Context Forwarding)*: **Completed** (`35/35` focused & `230/230` Python unit tests passed).
  - **Task 5.11.3** *(Node `PythonAiClient.queryAgent()` & Fenced User/Failure Repository Methods)*: **Completed** (`45/45` focused & `165/165` non-DB Node tests passed).
  - **Task 5.11.4** *(`POST /api/conversations/:conversationId/messages` Complete Lifecycle, Bounded Heartbeat Settling & Safety Review)*: **Completed** (`65/65` focused & `173/173` non-DB Node tests passed).
  - **Task 5.11.5** *(Integration, Regression, Live Agentic RAG E2E & Live 8-Turn Gemini Rolling Summary Verification)*: **Completed** (`175/175` non-DB Node tests, `7/7` real PostgreSQL tests, `230/230` Python unit tests, live Python/Node/Gemini/Qdrant/PostgreSQL E2E & rolling summary passed).
  - **Task 5.11.6** *(Documentation Closeout — `PHASE_5_11_README.md` & Roadmap Update)*: **Completed.**
- **Phase 5.12B:** **Completed (Frontend Conversation History UI & Light-Theme Redesign)** — See [PHASE_5_12B_README.md](./PHASE_5_12B_README.md).
  - **Tasks 5.12B.1–5.12B.4:** Read-only audit, conversation API client & helpers (`src/api/conversations.js`, `src/utils/chatHelpers.js`), `ConversationSidebar.jsx` & `UserChat.jsx` integration, light-theme UI redesign + Chrome desktop/mobile verification, Admin badge contrast & mobile header fixes, live full-stack `/chat` verification, and documentation closeout (`61/61` frontend tests & `vite build` passed). Next task: **Phase 5.13**.
- **Phase 5.13:** **Completed (End-to-End Verification)** — See [PHASE_5_13_README.md](./PHASE_5_13_README.md).
  - **Task 5.13.1** *(Read-Only Scope & Verification Audit)*: **Completed.**
  - **Task 5.13.2** *(Automated Regression Gate)*: **Completed** (`230/230` Python unit, `175/175` non-DB Node tests + `7` skipped opt-in DB tests, `61/61` frontend tests, Node typecheck/build, Vite build, and `git diff --check` passed).
  - **Task 5.13.3** *(Real PostgreSQL Concurrency & Summary Integration Gate)*: **Completed** (`7/7` passed with `--testTimeout=20000` against confirmed Supabase development PostgreSQL; baseline restored).
  - **Task 5.13.4** *(Live Full-Stack & Browser E2E Verification)*: **Completed** (live health, stateless `/api/chat/query` & `/api/agent/query`, 2-turn `/chat` contextual follow-up + citations + reload persistence + UI delete, desktop `1440×900` / mobile `390×844` overflow checks, live `409` conflict, and cleanup passed).
  - **Task 5.13.4A** *(Authorized Admin Account & Live Admin UI Verification Audit)*: **Completed** — read-only admin architecture and authorization audit completed (`0` active dev admin accounts prior to `5.13.4B`).
  - **Task 5.13.4B** *(Provision Development Admin & Live Admin UI Verification)*: **Completed** — dedicated development admin provisioned via `npm run create-admin`; live authorized Admin UI verification PASSED using the dedicated development admin account. Admin dashboard, real document listing (`AI__ML_lecture_3.pdf`), HTTP `200` access, `401` unauthenticated boundary, `403` normal-user boundary, and desktop/mobile layouts verified (read-only; upload/reindex/delete not live-tested).
  - **Task 5.13.5** *(Documentation Closeout — `PHASE_5_13_README.md` & Roadmap Update)*: **Completed** (including `5.13.4B`).
