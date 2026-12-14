# Phase 5.12B — Frontend Conversation History UI & Light-Theme Redesign

**Project:** Advanced Agentic Text-based RAG System
**Branch:** `dev`
**Phase Status:** Completed
**Last Updated:** 2026-12-08

---

## A. Phase Overview

Phase 5.12B integrates the React 19 frontend (`frontend/`) with the persistent conversation APIs owned by the Node.js API Gateway (`POST/GET /api/conversations`, `GET/PATCH/DELETE /api/conversations/:conversationId`, `POST /api/conversations/:conversationId/messages`), replaces legacy stateless chat usage on `/chat` with an Agentic-RAG-only persistent conversational experience, and aligns the frontend visual design to a cohesive light theme.

- **Node.js API Gateway (`backend/node-api/`):** Remains the sole public API, authentication, authorization, Prisma persistence, conversation locking, memory context, and rolling summary owner.
- **Python AI Backend (`backend/python-ai/`):** Remains stateless and internal-only (`X-Internal-API-Key`).
- **Frontend (`frontend/`):** Owns conversation list state, history loading, optimistic/persisted turn rendering, `409`/`processing`/`failed` UI states, citation inspection, and responsive desktop/mobile layouts.

---

## B. Architecture & Frontend Integration

1. **Conversation API Client (`frontend/src/api/conversations.js`):**
   - Uses the shared `requestJson()` client in `frontend/src/api/client.js` (automatic Bearer JWT injection, `AbortSignal` forwarding, and deduplicated `401` session expiration handling).
   - Exposes `createConversation`, `listConversations`, `getConversation`, `updateConversationTitle`, `deleteConversation`, and `sendConversationMessage`.
   - Preserves HTTP status codes (`401`, `404`, `409`, `422`, `502`, `504`) on `ApiError` so the UI can distinguish concurrency conflicts and upstream failures.

2. **Message Normalization (`frontend/src/utils/chatHelpers.js`):**
   - `normalizePersistedMessage()` and `normalizeConversationMessages()` map persisted PostgreSQL messages (`id`, `role`, `content`, `citations`, `status`, `sequence_number`, `turn_status`, `reply_to_message_id`, `created_at`) into a unified UI structure sorted deterministically by `sequence_number`.
   - `normalizeSendMessageResponse()` pairs the persisted `user_message` and `assistant_message`, attaching live `agent_response` metadata (`final_query`, `clarification_question`, `reason`, `used_fallback`, `attempts_used`, `retrieved_chunks_count`) when returned.
   - `getAssistantStatusMeta()` supports Agentic statuses (`answered`, `clarification_needed`, `invalid_query`, `abstained`, `error`, and `used_fallback`) using white light-theme cards with soft diffuse shadows.

3. **Sidebar, Controller & History Loading (`frontend/src/components/ConversationSidebar.jsx`, `frontend/src/utils/conversationController.js`, `frontend/src/pages/UserChat.jsx`):**
   - `executeSelectConversation()` enforces request-epoch race protection (`historyEpochRef`) and handles `404` by refreshing the conversation list.
   - `executeSendMessage()` auto-creates a conversation on the first message when none is active, reuses `activeConversationId` on subsequent turns, handles `409 Conflict` by reloading conversation history, and marks failed/timed-out turns while preserving unsent input.
   - `executeDeleteConversation()` removes deleted conversations and resets active state if the active conversation was deleted.
   - `groupConversationsByDate()` and `getConversationInitial()` organize conversations into `Today`, `Yesterday`, and `Earlier` groups from `updated_at` with initial-letter avatars and accessible inline delete confirmation.

4. **Agentic RAG-Only Conversational Flow:**
   - `/chat` uses `POST /api/conversations/:conversationId/messages` exclusively (Agentic RAG only; Basic RAG is not offered as a conversational UI mode). Existing stateless Basic RAG and Agentic RAG APIs (`POST /api/chat/query`, `POST /api/agent/query`) remain preserved independently, and Agentic RAG uses the existing `FullRAGTool` and shared `RAGQueryService` retrieval engine.
   - `Source References` renders on `xl:` desktop when the selected assistant message has citations (`activeCitations.length > 0`), expanding the central chat panel when no citations are present; on `< xl` viewports, a `Sources (N)` button opens a modal bottom sheet.

---

## C. UI Redesign & Final Polish (`5.12B.3.5` & `5.12B.4`)

- **Light-Theme Design System:**
  - `#EEF3FC` application canvas, pastel gradient `/chat` frame (`#E8EFFC` to `#DCE5F8`), floating white sidebar (`#FFFFFF`), pale-blue chat workspace (`#EDF3FD`), white assistant cards, softly tinted periwinkle user bubbles (`#E3E8FB`), and `#737FE8` primary actions with `#5A657D` accessible secondary text.
  - Applied consistently across `App.jsx`, `UserChat.jsx`, `ConversationSidebar.jsx`, `Home.jsx`, `Login.jsx`, `Register.jsx`, and `AdminDashboard.jsx`.
- **Admin & Mobile Header Corrections (`5.12B.4`):**
  - Updated `getStatusBadgeMeta()` in `frontend/src/utils/documentHelpers.js` from dark-theme pastel text (`emerald-300`, `amber-300`, `rose-300`) to readable light-theme badge styles (`emerald-700`/`emerald-50`, `amber-800`/`amber-50`, `rose-700`/`rose-50`, `sky-700`/`sky-50`, `#5663D1`/`#EEF1FD`).
  - Updated `frontend/src/App.jsx` so `<nav>` wraps cleanly onto a second full-width row on `< sm` mobile (`390 × 844`), preventing brand truncation and two-line wrapping in Admin navigation while preserving the desktop single-row header.

---

## D. Verification Summary

### 1. Automated Frontend Tests & Build
- `cd frontend && node --test tests/*.test.mjs`: **61/61 passed** (`0` failed, `0` skipped), covering API client auth/401 behavior, auth forms/guards, health display, document helpers/status badges, chat helpers, and conversation API/controller/date-grouping helpers.
- `cd frontend && npm run build`: **Passed** (`dist/assets/index-QrtTDe6i.css`, `dist/assets/index-C6v8EedE.js`).
- `git diff --check`: **Passed** (exit code `0`).

### 2. Live Full-Stack Browser Verification (`/chat`)
Verified in headless Chrome (`1440 × 900` desktop and `390 × 844` mobile) against running local **Node API (`127.0.0.1:8000`)**, **Python FastAPI (`127.0.0.1:8001`)**, **PostgreSQL**, **Qdrant (`document_chunks`, 768d Cosine)**, and **Google Gemini**:
- `GET /api/health` returned `status: "ok"` across all 4 services.
- Registered a disposable normal user via `POST /api/auth/register` (`201`), signed in via `/login` UI (`POST /api/auth/login`, `200`), and opened `/chat`.
- Submitted `"What is XCON and what did it save for DEC?"` via the composer: auto-created conversation, executed Agentic RAG, rendered `"Agentic Answer · 1 attempt · 1 citation · 5 chunks retrieved"`, and displayed `Source References` (`AI__ML_lecture_3.pdf`, `Page 19`, `Chunk #31`, `Score: 0.649`).
- Verified `+ New Chat` empty state and persisted history reload upon re-selecting the conversation.
- Verified `document.documentElement.scrollWidth === window.innerWidth` (`1440 === 1440` desktop; `390 === 390` mobile).
- Safely deleted the disposable test conversation via UI `Delete → Confirm` (`0` conversations remaining).
- **Limitations:** `409 Conflict`, `processing`, and `failed` turn states were not forced in the live run (covered by unit tests in `frontend/tests/conversations.test.mjs`).

### 3. Admin Dashboard Chrome Verification (`/admin`)
- Verified in headless Chrome (`1440 × 900` desktop and `390 × 844` mobile) with mocked `/api/auth/me` (admin role) and `/api/admin/documents` (`indexed`, `processing`, `failed` rows) to validate the Task A badge contrast fix and Task B mobile 2-row header fix without modifying backend data.
- Confirmed readable badge colors, single-line mobile nav pills (`Home`, `User Chat`, `Admin Dashboard`), untruncated brand title, and `scrollWidth === innerWidth` (`1440 === 1440` and `390 === 390`).
