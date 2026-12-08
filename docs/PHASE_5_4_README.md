# Phase 5.4 — Conversation & Message Persistence and Concurrency Control

**Project:** Advanced Agentic Text-based RAG System
**Branch:** `dev`
**Phase Status:** Completed
**Last Updated:** 2026-12-08

---

## A. Overview

Phase 5.4 establishes the PostgreSQL persistence layer and concurrency-control primitives for multi-turn conversations in the Node.js API Gateway (`backend/node-api/`).

### Why It Matters
- **Persistent Multi-Turn History:** Prior phases (`1`–`4`) supported stateless `/api/chat/query` and `/api/agent/query` requests without saved chat threads. Phase 5.4 adds durable `conversations` and `messages` tables so users can resume, inspect, and manage conversation history.
- **Safe Concurrent Turn Execution:** When two requests hit the same conversation simultaneously—or when an earlier request stalls mid-generation—without row locking and fencing, messages can interleave out of order or an old request can overwrite a newer turn.
- **Architectural Fit:** Under [PHASE_5_ARCHITECTURE_AND_ROADMAP.md](./PHASE_5_ARCHITECTURE_AND_ROADMAP.md), **Node.js + Prisma** is the sole owner of `conversations` and `messages`. The Python FastAPI backend executes stateless AI operations and never reads or writes conversation tables directly.

---

## B. Database Architecture

### Migration & Ownership
- **Prisma Schema:** [`backend/node-api/prisma/schema.prisma`](../backend/node-api/prisma/schema.prisma)
- **Additive Migration:** [`backend/node-api/prisma/migrations/20261208062500_add_conversations_and_messages/migration.sql`](../backend/node-api/prisma/migrations/20261208062500_add_conversations_and_messages/migration.sql)
- **Existing Tables Preserved:** Existing `users`, `documents`, and `alembic_version` tables (and Python's historical Alembic migrations) remain untouched.

### `conversations` Table

| Column | Type | Nullable | Default / Notes |
| :--- | :--- | :--- | :--- |
| `id` | `UUID` | No | Primary key (`conversations_pkey`), `@default(uuid())` |
| `user_id` | `UUID` | No | FK -> `users(id)` `ON DELETE CASCADE` (`conversations_user_id_fkey`) |
| `title` | `VARCHAR(255)` | No | Conversation title |
| `summary_text` | `TEXT` | Yes | Rolling memory summary (reserved for Phase 5.10) |
| `summarized_until_message_id` | `UUID` | Yes | Watermark message ID for summary compaction |
| `active_request_id` | `UUID` | Yes | Current lease/claim UUID while processing |
| `processing_heartbeat_at` | `TIMESTAMPTZ(6)` | Yes | Last heartbeat timestamp for active lease |
| `created_at` | `TIMESTAMPTZ(6)` | No | `CURRENT_TIMESTAMP` |
| `updated_at` | `TIMESTAMPTZ(6)` | No | `CURRENT_TIMESTAMP` (`@updatedAt` in Prisma; explicit `NOW()` in raw SQL) |

**Indexes on `conversations`:**
- `ix_conversations_user_id` on `(user_id)`
- `ix_conversations_user_id_updated_at` on `(user_id, updated_at)`

### `messages` Table

| Column | Type | Nullable | Default / Notes |
| :--- | :--- | :--- | :--- |
| `id` | `UUID` | No | Primary key (`messages_pkey`), `@default(uuid())` |
| `conversation_id` | `UUID` | No | FK -> `conversations(id)` `ON DELETE CASCADE` (`messages_conversation_id_fkey`) |
| `role` | `VARCHAR(16)` | No | `"user"` or `"assistant"` |
| `content` | `TEXT` | No | Message body |
| `citations_json` | `JSONB` | Yes | Serialized citation array |
| `status` | `VARCHAR(32)` | Yes | Agent/response status metadata |
| `sequence_number` | `INTEGER` | No | Strictly monotonic per conversation (`1, 2, 3, ...`) |
| `turn_status` | `VARCHAR(32)` | No | `"processing"`, `"completed"`, or `"failed"` |
| `request_id` | `UUID` | Yes | Request/claim UUID that produced this message |
| `reply_to_message_id` | `UUID` | Yes | Links assistant reply to the user message it answers |
| `created_at` | `TIMESTAMPTZ(6)` | No | `CURRENT_TIMESTAMP` |

**Indexes & Constraints on `messages`:**
- `uq_messages_conversation_id_sequence_number`: `UNIQUE (conversation_id, sequence_number)`
- `ix_messages_conversation_id` on `(conversation_id)`
- `ix_messages_request_id` on `(request_id)`

---

## C. Repository Implementation

Implemented in [`conversation.types.ts`](../backend/node-api/src/modules/conversations/conversation.types.ts) and `PrismaConversationRepository` in [`conversation.repository.ts`](../backend/node-api/src/modules/conversations/conversation.repository.ts).

### Conversation CRUD & Ownership
- `createConversation({ userId, title? })`: Validates `userId` as a UUID, trims and caps `title` at 255 characters (defaulting to `"New Conversation"`), and inserts the row.
- `findByIdForUser(conversationId, userId)` & `getMetadataForUser(conversationId, userId)`: Return `null` for invalid UUIDs or missing/unowned records (`where: { id, userId }`).
- `listByUser(userId, { limit?, offset? })`: Clamps `limit` to `1..100` (default `20`) and `offset` to `>= 0`, returning `{ conversations, total }` ordered by `updatedAt DESC, createdAt DESC`.
- `updateTitleForUser(conversationId, userId, title)`: Verifies ownership inside `$transaction` before updating `title`, returning `null` if missing/unowned.
- `deleteForUser(conversationId, userId)`: Executes `deleteMany({ where: { id, userId } })` and returns `result.count > 0` (PostgreSQL `ON DELETE CASCADE` removes child messages).

### Message Persistence & Queries
- `createMessageWithSequence(input)`: Validates UUIDs (`conversationId`, `userId`, and optional `requestId`, `replyToMessageId`), locks the owner-scoped conversation row `FOR UPDATE`, computes `MAX(sequence_number) + 1`, inserts the message, and sets `conversations.updated_at = NOW()`. Maps Prisma `P2002` to `SequenceAllocationConflictError`.
- `listMessagesForConversation(conversationId, userId)`: Verifies ownership and returns messages ordered by `sequenceNumber ASC`.
- `findMessageByIdForConversation(messageId, conversationId, userId)`: Verifies conversation ownership and fetches `{ id: messageId, conversationId }`.
- `listLatestMessages(conversationId, userId, { limit? })`: Verifies ownership, fetches the latest `limit` (clamped `1..100`) messages descending, and reverses them into ascending chronological order.
- `getMaxSequenceNumber(conversationId, userId)`: Verifies ownership and returns `_max.sequenceNumber ?? 0` (or `null` if unowned/missing).

### Domain Errors
- `ConversationNotFoundError`
- `SequenceAllocationConflictError`
- `ConversationConflictError` (carries `activeRequestId`)
- `ConversationLockLostError`
- `InvalidReplyReferenceError`

---

## D. Concurrency Control

To keep database transactions short, **no external AI, Python, or Gemini calls ever run inside a PostgreSQL transaction**. Instead, `PrismaConversationRepository` coordinates concurrent requests using short, atomic transactions and lease checks configured by `CONVERSATION_LOCK_TIMEOUT_MINUTES` (positive integer, default `5` in [`env.ts`](../backend/node-api/src/config/env.ts)):

```mermaid
sequenceDiagram
    participant R as "Request (requestId)"
    participant DB as "PostgreSQL (conversations / messages)"
    R->>DB: "1. claimConversation (FOR UPDATE + NOW() lease check)"
    alt "Active non-stale lease"
        DB-->>R: "ConversationConflictError"
    else "Idle or stale lease"
        DB-->>R: "Optional stale recovery + active_request_id = requestId"
        R->>DB: "2. createMessageWithSequence (user, turn_status = processing)"
        Note over R: "3. External AI execution (outside DB transaction)"
        loop "Periodic"
            R->>DB: "renewHeartbeat (WHERE active_request_id = requestId)"
        end
        R->>DB: "4. persistFencedAssistantMessage (FOR UPDATE + active_request_id == requestId)"
        R->>DB: "5. releaseConversationClaim (WHERE active_request_id = requestId)"
    end
```

### Key Mechanisms
1. **Atomic Conversation Claim (`claimConversation`):** Locks the owner-scoped `conversations` row with `SELECT ... FOR UPDATE` and checks staleness in PostgreSQL using `NOW() - make_interval(mins => ...)`. An active non-stale lease throws `ConversationConflictError`.
2. **Stale Claim Recovery:** If `active_request_id` is set and either `processing_heartbeat_at` is older than `CONVERSATION_LOCK_TIMEOUT_MINUTES` or `processing_heartbeat_at IS NULL`, the recovering transaction marks **only** that `previousRequestId`'s `role = 'user' AND turn_status = 'processing'` messages as `'failed'` before claiming the row.
3. **Conditional Heartbeat (`renewHeartbeat`):** Runs `UPDATE conversations SET processing_heartbeat_at = NOW(), updated_at = NOW() WHERE id = ... AND user_id = ... AND active_request_id = ...`. Returns `true` only when `rowcount === 1`; if `false`, ownership was lost.
4. **Fencing (`persistFencedAssistantMessage`, `updateSummaryIfFenced`):** Locks the conversation `FOR UPDATE` and verifies `active_request_id === requestId` before writing, throwing `ConversationLockLostError` if superseded. `persistFencedAssistantMessage` also validates `replyToMessageId` (`role = 'user'`, `conversationId`, `requestId`, and `turnStatus === 'processing'` when `markReplyCompleted` is true) before inserting and verifies `completedCount === 1`. `updateSummaryIfFenced` verifies `summarizedUntilMessageId` belongs to `conversationId`.
5. **Conditional Release (`releaseConversationClaim`):** Clears `active_request_id = NULL, processing_heartbeat_at = NULL, updated_at = NOW()` **only** when `active_request_id = requestId`, preventing a stale request from releasing a newer request's lock.
6. **Monotonic `sequence_number`:** Allocated inside the `FOR UPDATE` transaction via `MAX(sequence_number) + 1`, backed by `UNIQUE (conversation_id, sequence_number)`.
7. **Explicit `updated_at = NOW()`:** Prisma's `@updatedAt` only triggers on Prisma Client `.update()` calls, so every raw SQL `UPDATE` on `conversations` explicitly sets `updated_at = NOW()`.

---

## E. Testing & Verification

| Suite / Check | Scope | Verified Result |
| :--- | :--- | :--- |
| [`conversation.repository.test.ts`](../backend/node-api/tests/conversation.repository.test.ts) | Mocked Prisma unit tests (CRUD, sequence allocation, fencing, heartbeat, recovery, reply validation, error propagation) | **31/31 passed** |
| [`integrationDbConfig.test.ts`](../backend/node-api/tests/integrationDbConfig.test.ts) | Integration DB safety guard (`TEST_DATABASE_URL`, no `DATABASE_URL` fallback, `NODE_ENV=production` block) | **6/6 passed** |
| [`conversation.concurrency.integration.test.ts`](../backend/node-api/tests/conversation.concurrency.integration.test.ts) | Real PostgreSQL concurrency races, stale recovery, fencing, conditional heartbeat/release, `updated_at` advancement | **5/5 passed** *(with explicit `TEST_DATABASE_URL` + `ALLOW_DEV_DATABASE_INTEGRATION_TESTS=true`)* |
| Default `npm test` (without `TEST_DATABASE_URL`) | Full Node API test suite | **13 test files passed (132 tests passed)**, **1 integration file skipped (5 tests)** |
| `npm run typecheck` / `npm run build` | TypeScript compilation (`tsc --noEmit` and `tsc`) | **Passed** |
| `npx prisma validate` / `npx prisma migrate status` | Schema & migration verification | **Passed** (`2 migrations`, schema up to date) |

---

## F. Architecture Decisions & Limitations

- **Single-Writer Ownership:** Node.js + Prisma owns all reads and writes on `conversations` and `messages`. Python must not query these tables directly.
- **What Phase 5.4 Does Not Implement:** Phase 5.4 provides the database schema and repository primitives only. It does **not** implement HTTP routes (Phase 5.5), `MemoryService` context building (Phase 5.6), context-aware Python RAG/summarization (Phases 5.7–5.10), or end-to-end send-message turn orchestration (Phase 5.11).

---

## G. Completion Summary

Phase 5.4 is **complete and verified** across schema migration, repository unit tests, and live PostgreSQL concurrency integration tests.
