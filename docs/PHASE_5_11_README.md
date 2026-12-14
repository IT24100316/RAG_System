# Phase 5.11 — Agentic RAG Conversation Lifecycle Integration

**Project:** Advanced Agentic Text-based RAG System
**Branch:** `dev`
**Phase Status:** Completed
**Last Updated:** 2026-12-08

---

## A. Phase Overview

Phase 5.11 integrates the Python Agentic RAG pipeline (`MainAgent`) with the Node.js API Gateway's conversation persistence, concurrency control, memory context builder, and rolling summary orchestration via `POST /api/conversations/:conversationId/messages`.

- **Node.js API (`backend/node-api/`):** Owns authentication, request validation, conversation/message persistence, atomic claims, heartbeat renewal, fencing, `MemoryService` context building, `SummaryService` orchestration, and conditional claim release.
- **Python FastAPI (`backend/python-ai/`):** Statelessly executes Agentic RAG (`POST /internal/agent/query`) and rolling summarization (`POST /internal/memory/summarize`) without accessing `conversations` or `messages` tables.

---

## B. Architectural Decision

- **Agentic RAG Only for Conversations:** The conversational endpoint `POST /api/conversations/:conversationId/messages` uses **Agentic RAG exclusively** (`POST /internal/agent/query`). There is no separate Basic RAG conversational mode.
- **Shared Retrieval Engine Preserved:** `MainAgent → QueryUnderstandingComponent → PlannerComponent → FullRAGTool → RAGQueryService → AnswerEvaluator`. Existing `RAGQueryService` remains the single underlying retrieval and grounded generation engine called by `FullRAGTool` (no second retrieval engine was introduced).
- **Backward Compatibility:** Existing stateless endpoints (`POST /api/chat/query`, `POST /api/agent/query`, `POST /internal/chat/query`, `POST /internal/agent/query` without `conversation_context`) remain intact.

---

## C. Task-by-Task Implementation

### 5.11.1 — Read-Only Integration Audit
- Audited Node conversation CRUD, repository concurrency/fencing, `MemoryService`, `SummaryService`, `PythonAiClient`, and Python `MainAgent` / `AgentQueryRequest`.
- Identified gaps: `MainAgent.run()` / `AgentQueryRequest` lacked optional `conversation_context` forwarding, `PythonAiClient` lacked `queryAgent()`, repository lacked `persistFencedUserMessage()` and `markUserMessageFailedIfFenced()`, and `POST /api/conversations/:conversationId/messages` had been deferred from Phase 5.5.

### 5.11.2 — Python Agentic RAG Context Integration
- [`AgentQueryRequest`](../backend/python-ai/app/schemas/agent.py#L7-L23): Reused `ConversationContext` from `app/schemas/memory.py` (`conversation_context: Optional[ConversationContext] = None`), preserving `extra="forbid"` and `question` validation.
- [`MainAgent.run()`](../backend/python-ai/app/agents/main_agent.py#L102-L210): Added optional `conversation_context` keyword parameter forwarded to `QueryUnderstandingComponent.analyze()` and `FullRAGTool.run()` across initial and retry attempts. When omitted, original stateless calls are preserved.
- [`execute_agent_query()`](../backend/python-ai/app/api/routes/agent.py#L38-L55): Forwards `payload.conversation_context` when provided.

### 5.11.3 — Node Agentic RAG Client & Fenced Repository Methods
- [`PythonAiClient.queryAgent()`](../backend/node-api/src/lib/pythonAiClient.ts#L322-L375): Calls `POST /internal/agent/query` with `X-Internal-API-Key` and `DEFAULT_AGENT_QUERY_TIMEOUT_MS` (`90_000` ms), maps `camelCase` `conversationContext` to `snake_case` `conversation_context` (`summary_text`, `recent_turns[].user_content`, `recent_turns[].assistant_content`) with no DB IDs, omits `conversation_context` when absent, and validates `AgentQueryResponse` with Zod.
- [`PrismaConversationRepository.persistFencedUserMessage()`](../backend/node-api/src/modules/conversations/conversation.repository.ts#L504-L565): Locks the conversation row `FOR UPDATE`, verifies `active_request_id === requestId`, allocates `MAX(sequence_number) + 1`, inserts the `user` message with `turn_status = "processing"` and `request_id`, and updates `updated_at = NOW()`.
- [`PrismaConversationRepository.markUserMessageFailedIfFenced()`](../backend/node-api/src/modules/conversations/conversation.repository.ts#L573-L635): Locks the conversation row `FOR UPDATE`, verifies `active_request_id === requestId`, transitions only matching `processing` user messages of the active request to `failed`, updates `updated_at` only if modified, and returns `{ updated: boolean }`.

### 5.11.4 — Complete Conversation Message Processing Lifecycle & Heartbeat Safety Review
- Route `POST /api/conversations/:conversationId/messages` in [`conversation.routes.ts`](../backend/node-api/src/modules/conversations/conversation.routes.ts#L118-L133) delegates to [`ConversationService.sendMessage()`](../backend/node-api/src/modules/conversations/conversation.service.ts#L345-L545) wired in [`app.ts`](../backend/node-api/src/app.ts).
- **Heartbeat & Concurrency Safety:**
  - Non-overlapping `setInterval` (`heartbeatInFlight` guard) calls `renewHeartbeat()` safely below `CONVERSATION_LOCK_TIMEOUT_MINUTES`.
  - `renewHeartbeat() === false` sets `claimLost = true` and stops scheduling (`409` before any write).
  - Transient `renewHeartbeat()` exceptions are caught/logged without unhandled rejections, leaving final `FOR UPDATE` + `active_request_id === requestId` repository fencing as authoritative.
  - `stopAndAwaitHeartbeat()` stops scheduling and awaits any in-flight heartbeat (bounded by `heartbeatCleanupTimeoutMs`, default `5_000` ms) before failure marking or `releaseConversationClaim()`.

### 5.11.5 — Integration, Regression & Live E2E Verification
- Verified via unit tests, mocked cross-component integration tests (`conversation.lifecycle.integration.test.ts`), opted-in real PostgreSQL concurrency/lifecycle tests (`conversation.concurrency.integration.test.ts`), live Agentic RAG E2E, and live Gemini rolling summary E2E.

### 5.11.6 — Documentation Closeout
- Created this `PHASE_5_11_README.md` and updated [PHASE_5_ARCHITECTURE_AND_ROADMAP.md](./PHASE_5_ARCHITECTURE_AND_ROADMAP.md).

---

## D. Conversation and Memory Lifecycle

1. **Authenticate & Validate:** `authenticate` verifies JWT + active user (`401`/`403`); Zod validates `conversationId` and `sendMessageSchema` (`422`).
2. **Claim Conversation:** `claimConversation()` acquires `active_request_id = requestId` (`404` if missing/unowned, `409` if active competing request).
3. **Fenced User Message:** `persistFencedUserMessage()` inserts `role = "user"`, `turn_status = "processing"`, `sequence_number = MAX + 1`.
4. **Build Memory Context:** `MemoryService.buildContext()` loads `summary_text` + latest `MEMORY_RECENT_TURNS_LIMIT` (`6`) **completed** `(user, assistant)` pairs after `summarized_until_message_id` (the current `processing` message is excluded).
5. **Heartbeat & Python Agentic RAG:** Starts heartbeat and calls `PythonAiClient.queryAgent()` (`POST /internal/agent/query`).
6. **Query Resolution, Retrieval & Evaluation:** Python `MainAgent` runs `QueryUnderstandingComponent` (resolving follow-ups), `PlannerComponent`, `FullRAGTool` → `RAGQueryService` (Qdrant + Gemini), and `AnswerEvaluator`.
7. **Fenced Assistant Persistence & Turn Completion:** Node derives non-empty content (`answer` → `clarification_question` → `reason` → fallback), preserves `status` and `citationsJson`, and calls `persistFencedAssistantMessage(..., replyToMessageId: userMessage.id, markReplyCompleted: true)` so assistant insertion and user `completed` transition commit atomically.
8. **Best-Effort Rolling Summary:** Calls `SummaryService.generateAndPersistSummary()` while holding the claim (non-lock errors logged/swallowed; `ConversationLockLostError` propagated).
9. **Bounded Heartbeat Shutdown & Conditional Release (`finally`):** Awaits in-flight heartbeat (bounded) and calls `releaseConversationClaim()` strictly `WHERE active_request_id = requestId`.
10. **Failure Recovery:** On Python/processing error (when claim is still held), `markUserMessageFailedIfFenced()` marks the `processing` user turn `failed` so it never enters future memory context, preserving the original HTTP error (`502`/`504`/`409`).

---

## E. Rolling Summary Generation

- `MemoryService.getSummarizableTurns()` selects only completed turns strictly after `summarized_until_message_id` beyond the newest `MEMORY_RECENT_TURNS_LIMIT` (`6`) completed turns.
- Node sends only `previous_summary` and `turns` (`user_content`, `assistant_content`) to Python `POST /internal/memory/summarize` (no DB IDs; Python never touches `conversations` or `messages`).
- Python calls Gemini (`LLMService.summarize_conversation()`) and returns `summary_text`.
- Node validates `summary_text` and atomically persists `(summary_text, summarized_until_message_id)` via `PrismaConversationRepository.updateSummaryIfFenced()`.

---

## F. Live Agentic RAG & Live Gemini Rolling Summary Verification

### Infrastructure Used
- **Node API:** `127.0.0.1:8000` (`dist/server.js`)
- **Python FastAPI:** `127.0.0.1:8001` (`uvicorn app.main:app`)
- **Gemini LLM / Embeddings:** `gemini-3.5-flash-lite` / `gemini-embedding-001`
- **Qdrant:** `document_chunks` (768-dim, Cosine) with indexed `AI__ML_lecture_3.pdf` (`f856c4ec-63c8-406f-b16e-a08876ae1170`, 53 chunks, 32 pages)
- **Database:** Supabase development PostgreSQL

### 1. Live Agentic RAG E2E Results
- **Live Python Agentic RAG (`POST /internal/agent/query`):** XCON question returned `HTTP 200`, `status: "answered"`, `retrieved_chunks_count: 5`, `attempts_used: 1`, grounded answer and citation (`AI__ML_lecture_3.pdf`, Page 19, Chunk 31, score `0.6491`).
- **Live Node-to-Python (`PythonAiClient.queryAgent()`):** Serialized `conversation_context`, resolved `"Why was it important?"` → `"Why was the XCON expert system important?"`, `status: "answered"`, `retrieved_chunks_count: 5`.
- **Full Live Conversation & Multi-Turn E2E (`POST /api/conversations/:id/messages`):**
  - Turn 1 (`"What is XCON and what did it save for DEC?"`): `HTTP 201`, `status: "answered"`, citations persisted, `reply_to_message_id` linked, claim released (`activeRequestId: null`).
  - Turn 2 (`"Why was it difficult to maintain?"`): `QueryUnderstandingComponent` resolved `"it"` → `"Why was the XCON expert system difficult to maintain?"`; `retrieved_chunks_count: 5`; `AnswerEvaluator` **intentionally abstained** (`status: "abstained"`, `citationsCount: 0`) because the lecture PDF lacked maintenance-difficulty details.
  - **Safe Failure Checks:** Verified `401` (unauthenticated), `422` (empty content), `404` (unknown conversation), and `409` (active competing claim).

### 2. Live Gemini Rolling Summary Results (8-Turn Live Conversation)
- **8/8 turns** returned `HTTP 201`, `agent_response.status: "answered"`, `turn_status: "completed"`, and valid `reply_to_message_id` pairing through the normal Node lifecycle (no mocked Gemini calls).
- **After Turn 7 (7 completed turns):**
  - Turn 1 (`"What is an expert system?"`) was summarized by live Gemini (255-char summary).
  - Turns 2–7 (6 turns) were retained verbatim as recent context (`MemoryService.buildContext()` confirmed `recentTurns.length === 6`).
  - Persisted watermark `summarizedUntilMessageId` matched Turn 1's assistant message ID: `62893131-356a-49fb-bf58-36f24c96eadb`.
  - `activeRequestId` in PostgreSQL was `null`.
- **After Turn 8 (8 completed turns, follow-up `"How does it store domain facts and rules?"`):**
  - Python received the persisted Turn 1 summary + 6 recent turns and resolved `"it"` → `"How does the knowledge base in an expert system store domain facts and rules?"` (`HTTP 201`, `status: "answered"`).
  - Rolling summary merged the previous summary with Turn 2 (`"What are the main components of an expert system?"`), advancing `summarizedUntilMessageId` atomically to Turn 2's assistant message ID: `9799d41c-ace9-40b9-8117-568ef7a3e974`.
  - Turns 3–8 (6 turns, starting with `"What is XCON and what did it save for DEC?"`) remained available after the watermark, with `activeRequestId: null`.

---

## G. Automated Verification Results

| Verification | Result |
| :--- | :--- |
| Node default test suite (`npm test`) | **175 passed, 7 skipped** (`19` files passed, `1` skipped) |
| Python unit suite (`pytest tests\unit`) | **230 passed** |
| Real PostgreSQL concurrency & lifecycle integration | **7 passed** (`0` failed, `0` skipped) |
| Mocked conversation lifecycle integration | **2 tests passed** (`conversation.lifecycle.integration.test.ts`) |
| Mocked summary orchestration integration | **3 tests passed** (`summary.orchestration.integration.test.ts`) |
| Live Python Agentic RAG | **Passed** |
| Live Node-to-Python HTTP | **Passed** |
| Live Gemini and Qdrant | **Passed** |
| Full live conversational E2E | **Passed** |
| Live Gemini rolling summary | **Passed** |
| Live PostgreSQL summary persistence | **Passed** |

*(Note: The 7 skipped tests in default `npm test` are opt-in PostgreSQL integration tests in [`conversation.concurrency.integration.test.ts`](../backend/node-api/tests/conversation.concurrency.integration.test.ts) skipped when `TEST_DATABASE_URL` is unset in `.env`; they were separately executed with explicit `TEST_DATABASE_URL` + `ALLOW_DEV_DATABASE_INTEGRATION_TESTS=true` and passed `7/7`.)*

---

## H. Cleanup, Safety & Known Limitations

- **Cleanup Verified:** Isolated test users and cascaded conversations/messages were deleted after live tests, returning Supabase development PostgreSQL to baseline (`users: 0`, `documents: 1`, `conversations: 0`, `messages: 0`). Existing `AI__ML_lecture_3.pdf` and Qdrant `document_chunks` remain intact; temporary Node/Python servers were stopped; no production DB or Phase 3 blind holdout dataset was accessed.
- **Remaining Limitation (Client Retry Idempotency):** Because `messages` has no client-idempotency-key column, concurrent duplicate submissions receive `409 Conflict`, and retrying after a `failed` turn creates a new turn (with `failed` turns excluded from `MemoryService` context).
