# Phase 5.5 — Conversation Public APIs

**Project:** Advanced Agentic Text-based RAG System
**Branch:** `dev`
**Phase Status:** Completed (Conversation CRUD APIs; Send-Message Turn Orchestration Deferred to Phase 5.11)
**Last Updated:** 2026-12-08

---

## A. Overview

Phase 5.5 exposes authenticated REST endpoints in the Node.js API Gateway (`backend/node-api/`) for creating, listing, inspecting, renaming, and deleting user conversations.

### Architecture & Ownership Model
- **Public Entry Point:** All endpoints are mounted under `/api/conversations` in [`app.ts`](../backend/node-api/src/app.ts).
- **Authentication:** Every route runs behind `authenticate` (`createAuthenticateMiddleware`), requiring a valid Bearer JWT and an active `User` record in PostgreSQL. Any active user (`user` or `admin`) can manage their own conversations; `requireAdmin` is not applied.
- **Owner-Scoped Authorization:** User identity is derived strictly from `req.user.id`. Client-supplied `userId` or `user_id` fields are stripped and ignored.

---

## B. Implemented Endpoints

Defined in [`conversation.routes.ts`](../backend/node-api/src/modules/conversations/conversation.routes.ts) and [`conversation.service.ts`](../backend/node-api/src/modules/conversations/conversation.service.ts).

| Method | Path | Request | Success Response | Status Codes |
| :--- | :--- | :--- | :--- | :--- |
| `POST` | `/api/conversations` | `{ title?: string }` (optional, trimmed `1..255`) | `{ conversation: ConversationDto }` | `201`, `401`, `403`, `422` |
| `GET` | `/api/conversations` | Query: `?limit=20&offset=0` (`limit` `1..100`, `offset >= 0`) | `{ conversations: ConversationDto[], total, limit, offset }` | `200`, `401`, `403`, `422` |
| `GET` | `/api/conversations/:conversationId` | Param: `conversationId` (UUID) | `{ conversation: ConversationDto, messages: MessageDto[] }` *(ordered by `sequence_number ASC`)* | `200`, `401`, `403`, `404`, `422` |
| `PATCH` | `/api/conversations/:conversationId` | Param: `conversationId` (UUID), Body: `{ title: string }` | `{ conversation: ConversationDto }` | `200`, `401`, `403`, `404`, `422` |
| `DELETE` | `/api/conversations/:conversationId` | Param: `conversationId` (UUID) | `{ deleted: true, conversation_id: string }` | `200`, `401`, `403`, `404`, `422` |

---

## C. Validation & DTOs

### Zod Schemas ([`conversation.schemas.ts`](../backend/node-api/src/modules/conversations/conversation.schemas.ts))
- `createConversationSchema`: Optional `title` (trimmed, non-empty `1..255` chars when provided; defaults to `"New Conversation"` in repository when omitted). `.strip()` removes unknown fields.
- `updateConversationTitleSchema`: Required `title` (trimmed, non-empty `1..255` chars), `.strip()`ped.
- `listConversationsQuerySchema`: Coerced integer `limit` (`1..100`, default `20`) and coerced integer `offset` (`>= 0`, default `0`), `.strip()`ped.
- `conversationIdParamSchema`: Trimmed UUID validated with `isValidUuid`.
- `sendMessageSchema`: Exported for future Phase 5.11 use (`content` trimmed, non-empty `1..2000` chars, `.strip()`ped). **No send-message route is mounted in Phase 5.5.**

### Public DTOs ([`conversation.service.ts`](../backend/node-api/src/modules/conversations/conversation.service.ts))

- **`ConversationDto`** (`toConversationDto`):
  - **Exposed:** `id`, `title`, `created_at`, `updated_at` (ISO-8601 strings).
  - **Intentionally Excluded:** `activeRequestId`, `processingHeartbeatAt`, `userId`, `summaryText`, `summarizedUntilMessageId`, and Prisma relation objects.
- **`MessageDto`** (`toMessageDto`):
  - **Exposed:** `id`, `conversation_id`, `role`, `content`, `citations`, `status`, `sequence_number`, `turn_status`, `reply_to_message_id`, `created_at`.
  - **Intentionally Excluded:** `requestId` and Prisma relation objects.

---

## D. Security

- **Authentication & Active-User Check:** `router.use(authenticate)` rejects unauthenticated/invalid tokens with `401` (`WWW-Authenticate: Bearer`) and inactive accounts with `403`.
- **IDOR Prevention:** Every service and repository call receives `req.user.id` from `getAuthenticatedUserId(req)` and scopes queries by `userId`.
- **Uniform `404` Responses:** Missing conversations and conversations owned by another user both return `404` (`{ detail: "Conversation not found.", status_code: 404 }`), preventing resource-existence leakage.
- **Pre-Query Validation:** Malformed UUIDs, invalid pagination parameters, and invalid request bodies return `422` before touching the repository.
- **Centralized Error Handling:** All route errors pass via `next(err)` to [`errorHandler`](../backend/node-api/src/middleware/errorHandler.ts), preserving `AppError` status codes and returning generic `500` responses (`{ detail: "An internal server error occurred.", status_code: 500 }`) without leaking database details or stack traces.

---

## E. Testing & Verification

| Suite / Check | Scope | Verified Result |
| :--- | :--- | :--- |
| [`conversation.routes.test.ts`](../backend/node-api/tests/conversation.routes.test.ts) | Supertest route tests across all 5 endpoints (`401`, `403`, `201`, `200`, `422`, identical `404` IDOR, spoofed `userId`, DTO field exclusion, `500` error handling) | **8/8 passed** |
| Focused conversation suite (`routes` + `service` + `repository`) | `npx vitest run tests/conversation.routes.test.ts tests/conversation.service.test.ts tests/conversation.repository.test.ts` | **3 files, 53/53 passed** *(8 route + 14 service + 31 repository)* |
| Full Node API suite (`npm test`) | All Node unit and route tests (without `TEST_DATABASE_URL`) | **13 test files passed (132 tests passed)**, **1 integration file skipped (5 tests)** |
| `npm run typecheck` | `tsc --noEmit -p tsconfig.json` | **Passed** (exit code 0) |
| `npm run build` | `tsc -p tsconfig.json` | **Passed** (exit code 0) |
| `npx prisma validate` | Prisma schema validation | **Passed** |
| `git diff --check` | Whitespace and patch cleanliness | **Passed** (exit code 0) |

---

## F. Architecture Decision — Send-Message Deferral (Option A)

During Task 5.5.4, the lifecycle audit evaluated implementing `POST /api/conversations/:conversationId/messages` in Phase 5.5 versus deferring it to Phase 5.11. **Option A (deferral to Phase 5.11)** was approved:

- **Why Deferred:** Persisting a user message with `turn_status = "processing"` and releasing the conversation claim without an assistant response would leave orphaned `"processing"` messages that stale-claim recovery never cleans up.
- **Dependencies:** The complete send-message lifecycle depends on:
  - **Phase 5.6:** `MemoryService` context builder.
  - **Phases 5.7–5.9:** Context-aware Python `QueryUnderstanding`, `FullRAGTool`/`RAGQueryService`, and `AnswerEvaluator`.
  - **Phase 5.10:** Stateless summary generation (`POST /internal/memory/summarize`) and fenced summary persistence.
- **Phase 5.11 Scope:** Phase 5.11 will implement `POST /api/conversations/:conversationId/messages` with the full 10-step lifecycle (claim, `processing` user turn, memory context, context-aware Python AI execution, heartbeat renewal, fenced assistant persistence, user turn completion, fenced failure marking on AI error, conditional release, and retry/duplicate safety).
- **Preserved Artifact:** `sendMessageSchema` remains exported in [`conversation.schemas.ts`](../backend/node-api/src/modules/conversations/conversation.schemas.ts), with no route mounted yet.

---

## G. Completion Summary

Phase 5.5 is **complete and verified** for authenticated Conversation CRUD APIs (`POST/GET /api/conversations`, `GET/PATCH/DELETE /api/conversations/:conversationId`), with `POST /api/conversations/:conversationId/messages` cleanly deferred to Phase 5.11.
