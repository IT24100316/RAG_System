# Phase 5.10 — Summary Memory Generation

**Project:** Advanced Agentic Text-based RAG System
**Branch:** `dev`
**Phase Status:** Completed
**Last Updated:** 2026-12-08

---

## 1. Phase Overview & Ownership Architecture

Phase 5.10 implements **rolling conversation summary memory generation** while preserving the strict three-tier responsibility boundary between Node.js and Python:

- **Node.js API (`backend/node-api/`):** Owns conversation history retrieval, eligible summarizable-turn selection, watermark tracking (`summarized_until_message_id`), frozen-watermark orchestration (`SummaryService`), `PythonAiClient` HTTP serialization, and atomic fenced persistence via `PrismaConversationRepository.updateSummaryIfFenced()`.
- **Python FastAPI (`backend/python-ai/`):** Statelessly generates summary text from `previous_summary` and `turns` via `POST /internal/memory/summarize` using Gemini. Python **never** reads or writes the `conversations` or `messages` PostgreSQL tables.

```mermaid
flowchart LR
    Node["SummaryService (Node.js)"] -->|"1. getSummarizableTurns()"| Mem["MemoryService (Node.js)"]
    Mem -->|"2. Completed turns after watermark"| Node
    Node -->|"3. Freeze turns + targetWatermarkMessageId"| Client["PythonAiClient (Node.js)"]
    Client -->|"4. POST /internal/memory/summarize\n(X-Internal-API-Key, snake_case)"| Py["internal_memory_summarize (Python)"]
    Py -->|"5. summarize_conversation()"| LLM["Gemini LLM"]
    LLM -->|"6. summary_text"| Node
    Node -->|"7. updateSummaryIfFenced()\n(FOR UPDATE + active_request_id == requestId)"| PG[("PostgreSQL (conversations)")]
```

---

## 2. Python Stateless Summary Generation (Phase 5.10.2)

- **Endpoint:** `POST /internal/memory/summarize` in [`internal_ai.py`](../backend/python-ai/app/api/routes/internal_ai.py#L76-L94), protected by internal service authentication (`X-Internal-API-Key`).
- **Schemas ([`memory.py`](../backend/python-ai/app/schemas/memory.py#L46-L89)):**
  - `SummarizeTurnInput`: `user_content` (1–10,000 chars) and `assistant_content` (1–30,000 chars) with `ConfigDict(extra="forbid")` so database IDs or extra fields are rejected.
  - `SummarizeMemoryRequest`: optional `previous_summary` (max 12,000 chars, whitespace-normalized) and `turns` (`min_length=1`, `max_length=50`), with `ConfigDict(extra="forbid")`.
  - `SummarizeMemoryResponse`: `summary_text` (`min_length=1`, `max_length=12,000`).
- **LLM Generation ([`llm_service.py`](../backend/python-ai/app/services/llm_service.py#L170-L377)):**
  - `build_summary_prompt(previous_summary, turns)` wraps `<previous_summary>` and `<conversation_turns>` in explicit delimiter tags.
  - `LLMService.summarize_conversation()` uses `SUMMARY_SYSTEM_INSTRUCTION` (treating conversation inputs strictly as untrusted data, returning plain summary text without markdown fences), raises `LLMServiceError` on empty responses, and bounds output to `MAX_SUMMARY_TEXT_LENGTH` (12,000 characters).

---

## 3. Node.js Summarizable-Turn Selection (Phase 5.10.3)

Implemented in [`MemoryService.getSummarizableTurns()`](../backend/node-api/src/modules/conversations/memory.service.ts#L214-L241):
1. Loads ordered **completed** `(user, assistant)` turn pairs after `summarized_until_message_id` (falling back to all completed turns if the watermark is missing or stale, consistent with `MemoryService.buildContext()`). Incomplete (`processing`, `failed`) or unpaired turns are excluded.
2. Reads `MEMORY_RECENT_TURNS_LIMIT` (default `6`).
3. If `completeTurns.length <= limit`, returns `turnsToSummarize: []` and `targetWatermarkMessageId: null` so the latest `limit` turns remain verbatim in recent context.
4. If `completeTurns.length > limit`, selects the oldest `overflowCount = completeTurns.length - limit` complete turns (`completeTurns.slice(0, overflowCount)`) and sets `targetWatermarkMessageId` to the `assistantMessageId` of the last turn in `turnsToSummarize`.

---

## 4. `SummaryService` Orchestration & Frozen Watermark Behavior (Phase 5.10.4)

Implemented in [`SummaryService.generateAndPersistSummary()`](../backend/node-api/src/modules/conversations/summary.service.ts#L68-L139):
1. Validates `requestId` as a UUID.
2. Calls `memoryService.getSummarizableTurns({ conversationId, userId })`.
3. If `turnsToSummarize.length === 0` or `targetWatermarkMessageId === null`, returns `{ status: "skipped", reason: "no_summarizable_turns", ... }` without calling Python or writing to PostgreSQL.
4. **Frozen Watermark Guarantee:** Captures `frozenTurns = selection.turnsToSummarize` and `frozenWatermarkId = selection.targetWatermarkMessageId` *before* calling Python. Even if additional turns arrive while Python is generating the summary, `SummaryService` persists `frozenWatermarkId` — never a post-call re-computed watermark — so newer unsummarized turns are never accidentally skipped by the watermark.
5. Calls `pythonAiClient.summarizeConversation({ previousSummary, turns }, { timeoutMs })`.
6. Validates non-empty summary text within `MAX_SUMMARY_TEXT_LENGTH` (12,000 chars).
7. Calls `conversationRepository.updateSummaryIfFenced({ conversationId, userId, requestId, summaryText, summarizedUntilMessageId: frozenWatermarkId })` and returns `{ status: "updated", ... }`.

---

## 5. `PythonAiClient` Contract & `snake_case` Mapping

Implemented in [`PythonAiClient.summarizeConversation()`](../backend/node-api/src/lib/pythonAiClient.ts#L222-L271):
- Rejects empty `turns` locally with `PythonAiClientError(..., 422, "PYTHON_AI_INVALID_REQUEST")`.
- Maps camelCase TypeScript inputs to strict `snake_case` JSON:
  ```json
  {
    "previous_summary": "... | null",
    "turns": [
      { "user_content": "...", "assistant_content": "..." }
    ]
  }
  ```
- Intentionally omits all database IDs (`conversationId`, `userId`, `requestId`, `userMessageId`, `assistantMessageId`, `targetWatermarkMessageId`).
- Posts to `/internal/memory/summarize` with `X-Internal-API-Key` and `DEFAULT_SUMMARIZE_TIMEOUT_MS` (`60_000` ms default, configurable per call).
- Validates that `summary_text` is a non-empty string `<= 12_000` characters, throwing `PythonAiClientError(..., 502, "PYTHON_AI_INVALID_RESPONSE")` otherwise.

---

## 6. Fenced Atomic Persistence & Rolling Summary Behavior

Implemented in [`PrismaConversationRepository.updateSummaryIfFenced()`](../backend/node-api/src/modules/conversations/conversation.repository.ts#L626-L700):
- Runs inside `prisma.$transaction`:
  1. Locks the conversation row with `SELECT id, active_request_id FROM conversations WHERE id = ... AND user_id = ... FOR UPDATE`.
  2. Throws `ConversationNotFoundError` if missing or unowned.
  3. Verifies `active_request_id === cleanRequestId`; otherwise throws `ConversationLockLostError`.
  4. Verifies `summarizedUntilMessageId` belongs to the conversation.
  5. Atomically updates `summary_text`, `summarized_until_message_id`, and `updated_at = NOW()` with `WHERE id = ... AND user_id = ... AND active_request_id = ...`.
- **Rolling Summaries:** On subsequent summarizations, `previous_summary` contains the prior `summary_text`, and only turns strictly after `summarized_until_message_id` (excluding the newest `MEMORY_RECENT_TURNS_LIMIT` turns) are sent to Python. Post-summary `MemoryService.buildContext()` returns the updated `summaryText` plus only turns after the new watermark.

---

## 7. Error Handling & Stale Claim Protection

- **Stale claim / lock loss:** If another request acquires `active_request_id` while `SummaryService` is running (including mid-flight during the Python HTTP call), `updateSummaryIfFenced()` throws `ConversationLockLostError` without overwriting the newer summary or watermark.
- **Python HTTP / timeout / invalid payload:** Propagates `PythonAiClientError` (e.g., `502`, `504`, `422`) before `updateSummaryIfFenced()` is called, leaving existing `summary_text` and `summarized_until_message_id` untouched.

---

## 8. Test Coverage & Verified Results

### A. Default Node API Verification (`backend/node-api`)

Run with `npm test` (where `TEST_DATABASE_URL` is not configured in `.env`, so PostgreSQL integration tests are safely skipped):

| Check | Command | Verified Result |
| :--- | :--- | :--- |
| Full Node API suite | `npm test` | **17 test files passed \| 1 skipped (18 total)**; **157 tests passed \| 6 skipped (163 total)** |
| TypeScript check | `npm run typecheck` | **Passed** (exit code 0) |
| Production build | `npm run build` | **Passed** (exit code 0) |
| Git patch check | `git diff --check` | **Passed** (exit code 0) |

The 6 skipped tests in `npm test` belong to [`conversation.concurrency.integration.test.ts`](../backend/node-api/tests/conversation.concurrency.integration.test.ts) because `TEST_DATABASE_URL` is not configured in the persistent `.env` environment (it never falls back to `DATABASE_URL`).

Cross-component orchestration coverage (with mocked `fetch`, no live Gemini calls) lives in [`summary.orchestration.integration.test.ts`](../backend/node-api/tests/summary.orchestration.integration.test.ts) (3 tests), alongside unit suites [`summary.service.test.ts`](../backend/node-api/tests/summary.service.test.ts) (6 tests), [`memory.service.test.ts`](../backend/node-api/tests/memory.service.test.ts) (12 tests), [`conversation.repository.test.ts`](../backend/node-api/tests/conversation.repository.test.ts) (32 tests), and [`pythonAiClient.multipart.test.ts`](../backend/node-api/tests/pythonAiClient.multipart.test.ts) (5 tests).

### B. Explicitly Opted-In Real PostgreSQL Integration Run

Run explicitly against the verified Supabase development PostgreSQL database (`aws-1-ap-southeast-2.pooler.supabase.com:5432`) with `TEST_DATABASE_URL` and `ALLOW_DEV_DATABASE_INTEGRATION_TESTS=true` supplied in a temporary process environment:

```powershell
npx vitest run --testTimeout=30000 tests/conversation.concurrency.integration.test.ts
```

- **Result:** **6 passed | 0 failed | 0 skipped** (in [`conversation.concurrency.integration.test.ts`](../backend/node-api/tests/conversation.concurrency.integration.test.ts)).
- Verified atomic `SummaryService` summary + watermark persistence and `ConversationLockLostError` fencing against stale claims in real PostgreSQL transactions.
- All isolated synthetic test users (`test-<uuid>@example.local`) and cascaded conversations/messages were deleted by `afterEach` (`remaining === 0` asserted per test).

---

## 9. Known Limitations & Phase 5.11 Integration Boundary

- **Not yet wired into `POST /api/conversations/:conversationId/messages`:** `SummaryService` is standalone in Phase 5.10. Triggering summarization during the live send-message lifecycle (alongside conversation claim, `processing` user turn, memory context build, context-aware Python RAG execution, heartbeat renewal, fenced assistant/failure persistence, and conditional claim release) is deferred to **Phase 5.11**.
- **Remote PostgreSQL latency:** When running `conversation.concurrency.integration.test.ts` against the remote Supabase pooler, `--testTimeout=30000` is needed because individual multi-query tests take ~2–14 seconds.
- **No live Gemini verification in CI:** Python and Node tests mock Gemini/HTTP responses; live Gemini summary quality is deferred to end-to-end verification in Phase 5.11.
