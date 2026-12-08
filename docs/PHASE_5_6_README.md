# Phase 5.6 — Memory Context Builder

**Project:** Advanced Agentic Text-based RAG System
**Branch:** `dev`
**Phase Status:** Completed
**Last Updated:** 2026-12-08

---

## A. Objective & Scope

Phase 5.6 implements `MemoryService.buildContext()` in the Node.js API Gateway (`backend/node-api/`), constructing structured conversation memory from PostgreSQL records without calling Gemini, Python FastAPI, or any external AI provider.

### Responsibility Boundaries
- **Node.js + Prisma (`backend/node-api/`):** Owns conversation/message reads, watermark resolution, complete-turn pairing, and recent-turn window slicing.
- **Explicit Exclusions (Deferred to Phases 5.7–5.11):**
  - Python/Gemini context-aware `QueryUnderstanding`, `FullRAGTool`/`RAGQueryService`, and `AnswerEvaluator` (Phases 5.7–5.9).
  - Token/character budgeting (not added in Phase 5.6).
  - LLM-based summary generation and fenced summary persistence (Phase 5.10).
  - `POST /api/conversations/:conversationId/messages` send-message lifecycle (Phase 5.11).

---

## B. Task Breakdown & Implementation

### 1. Task 5.6.1 — Read-Only Architecture Audit
- Verified existing repository capabilities (`findByIdForUser`, `findMessageByIdForConversation`) and identified two gaps before implementation:
  1. Missing post-watermark repository query (`listMessagesAfterSequence`) to avoid loading already-summarized history.
  2. Unspecified recent-turn window limit, resolved in Task 5.6.2 via `MEMORY_RECENT_TURNS_LIMIT` (default `6`).

### 2. Task 5.6.2 — Post-Watermark Query & Memory Configuration
- **Repository Query ([`conversation.repository.ts`](../backend/node-api/src/modules/conversations/conversation.repository.ts) / [`conversation.types.ts`](../backend/node-api/src/modules/conversations/conversation.types.ts)):**
  - Added owner-scoped `listMessagesAfterSequence(conversationId, userId, afterSequenceNumber)`.
  - Validates `afterSequenceNumber` as a non-negative integer, verifies conversation ownership via `findByIdForUser`, filters `sequenceNumber > afterSequenceNumber`, and orders by `sequenceNumber ASC` with no arbitrary raw-message truncation.
- **Environment Configuration ([`env.ts`](../backend/node-api/src/config/env.ts)):**
  - Added `MEMORY_RECENT_TURNS_LIMIT` validated as a positive integer with default `6`, exposed through `getEnv()`.

### 3. Task 5.6.3 — `MemoryService` Implementation ([`memory.service.ts`](../backend/node-api/src/modules/conversations/memory.service.ts))
- **`MemoryService.buildContext({ conversationId, userId })`:**
  - **Watermark Resolution:** Uses `0` when `summarizedUntilMessageId` is `null`; otherwise resolves via `findMessageByIdForConversation(summarizedUntilMessageId, conversationId, userId)`, safely falling back to `0` if the referenced message is missing.
  - **Post-Watermark Retrieval:** Calls `listMessagesAfterSequence(conversationId, userId, afterSequenceNumber)`.
  - **Completed Exchange Pairing Rules:**
    - Sorts messages by `sequenceNumber ASC`.
    - Includes only `(user, assistant)` pairs where both have `turnStatus === "completed"`, both belong to `conversationId`, `assistant.replyToMessageId === user.id`, and `user.sequenceNumber < assistant.sequenceNumber`.
    - Excludes `processing`, `failed`, orphan user, orphan assistant, missing/unknown `replyToMessageId`, invalid role combinations, and cross-conversation references.
    - Handles duplicate completed assistant replies deterministically by keeping only the first valid reply in ascending `sequenceNumber` order.
  - **Recent-Turn Selection:** Slices the latest `N` complete exchanges (`completeTurns.slice(-limit)`) using `getEnv().MEMORY_RECENT_TURNS_LIMIT` (default `6` exchanges = up to `6` user + `6` assistant messages), preserving `summaryText` and `summarizedUntilMessageId` verbatim.
  - **Error Handling:** Returns `401 AppError` for invalid `userId`, `422 AppError` for invalid `conversationId`, `404 AppError` for missing/unowned conversations, and propagates unexpected repository errors unchanged.

---

## C. Files Created & Modified

| File | Change | Purpose |
| :--- | :--- | :--- |
| [`backend/node-api/src/config/env.ts`](../backend/node-api/src/config/env.ts) | Modified | Added `MEMORY_RECENT_TURNS_LIMIT` (positive int, default `6`) |
| [`backend/node-api/src/modules/conversations/conversation.types.ts`](../backend/node-api/src/modules/conversations/conversation.types.ts) | Modified | Added `listMessagesAfterSequence` to `ConversationRepository` |
| [`backend/node-api/src/modules/conversations/conversation.repository.ts`](../backend/node-api/src/modules/conversations/conversation.repository.ts) | Modified | Implemented `listMessagesAfterSequence` |
| [`backend/node-api/src/modules/conversations/memory.service.ts`](../backend/node-api/src/modules/conversations/memory.service.ts) | Created | Implemented `MemoryService.buildContext()` |
| [`backend/node-api/tests/env.config.test.ts`](../backend/node-api/tests/env.config.test.ts) | Created | 3 unit tests for `MEMORY_RECENT_TURNS_LIMIT` |
| [`backend/node-api/tests/conversation.repository.test.ts`](../backend/node-api/tests/conversation.repository.test.ts) | Modified | Added `listMessagesAfterSequence` unit tests (`32` total) |
| [`backend/node-api/tests/memory.service.test.ts`](../backend/node-api/tests/memory.service.test.ts) | Created | 9 unit test suites covering watermark, pairing, limits, and errors |

---

## D. Verification Results

| Suite / Check | Scope | Verified Result |
| :--- | :--- | :--- |
| [`memory.service.test.ts`](../backend/node-api/tests/memory.service.test.ts) | `MemoryService.buildContext()` mocked unit tests | **9/9 passed** |
| [`conversation.repository.test.ts`](../backend/node-api/tests/conversation.repository.test.ts) | Mocked Prisma repository unit tests | **32/32 passed** |
| [`conversation.service.test.ts`](../backend/node-api/tests/conversation.service.test.ts) | Conversation schema, DTO, and service unit tests | **14/14 passed** |
| [`env.config.test.ts`](../backend/node-api/tests/env.config.test.ts) | `MEMORY_RECENT_TURNS_LIMIT` validation & default tests | **3/3 passed** |
| Full Node API suite (`npm test`) | All Node unit and route tests (without `TEST_DATABASE_URL`) | **15 test files passed (145 tests passed)**, **1 PostgreSQL integration file skipped (5 tests)** |
| `npm run typecheck` | `tsc --noEmit -p tsconfig.json` | **Passed** (exit code 0) |
| `npm run build` | `tsc -p tsconfig.json` | **Passed** (exit code 0) |
| `npx prisma validate` | Prisma schema validation | **Passed** |
| `git diff --check` | Whitespace and patch cleanliness | **Passed** (exit code 0) |

---

## E. Completion Status & Next Step

Phase 5.6 is **complete and verified**. The next planned task is **Phase 5.7 — Context-Aware `QueryUnderstandingComponent`** in the Python AI backend (`backend/python-ai/`).
