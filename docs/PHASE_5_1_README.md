# Phase 5.1 – Architecture Audit & Finalized Concurrency Safety Design

**Project:** Advanced Agentic Text-based RAG System  
**Phase Status:** Completed Read-Only Audit & Design Review (Not Yet Implemented)  
**Last Updated:** 2026-12-07

> **Note:** This document records the finalized, approved **design specification** produced during Phase 5.1. None of the mechanisms, tables, endpoints, or dependencies below have been implemented yet.

---

## 1. Lease, Heartbeat & Stale Claim Recovery

To serialize concurrent message processing per conversation **without holding a database transaction open during Gemini, Qdrant, or `MainAgent` execution**:

- **Lease Fields (`conversations`):**
  - `active_request_id: Mapped[Optional[uuid.UUID]]` (nullable UUID)
  - `processing_heartbeat_at: Mapped[Optional[datetime]]` (nullable timezone-aware `DateTime`)
  - Configurable `CONVERSATION_LOCK_TIMEOUT_MINUTES` (e.g., `3`–`5` minutes) in `Settings`.
- **Heartbeat Renewal:** Between major non-DB stages (e.g., Query Understanding → Full RAG Tool → Answer Evaluator, via an optional lightweight callback), execute a short, immediately committed update:
  ```sql
  UPDATE conversations
  SET processing_heartbeat_at = :now
  WHERE id = :cid AND active_request_id = :claim_id
  ```
  If `rowcount == 0`, the claim was superseded and execution aborts before persisting further work.
- **Stale Claim Recovery:** A new request may take over an expired lease (`processing_heartbeat_at < :stale_cutoff`), recording the superseded `previous_request_id` so only that interrupted request's incomplete user message is marked `failed`.

---

## 2. Atomic Conversation Claim & Conditional Release

- **Atomic Claim (Short Committed Transaction Before Persisting User Message):**
  ```sql
  UPDATE conversations
  SET active_request_id = :claim_id, processing_heartbeat_at = :now
  WHERE id = :cid AND user_id = :uid
    AND (active_request_id IS NULL OR processing_heartbeat_at < :stale_cutoff)
  RETURNING id
  ```
  - If `0` rows are updated: return `404` when the conversation does not exist or is not owned by the caller, or `409 Conflict` (*"This conversation is currently processing another message. Please wait and retry."*) when another active lease holds the conversation.
  - Because the claim runs **before** inserting the user message, rejected concurrent requests never leave orphaned user messages.
- **Conditional Release (`finally` Block):**
  ```sql
  UPDATE conversations
  SET active_request_id = NULL, processing_heartbeat_at = NULL
  WHERE id = :cid AND active_request_id = :claim_id
  ```
  Conditioning on `active_request_id = :claim_id` guarantees that a stale or crashed request can never clear a newer request's lock.

---

## 3. Fencing Before Assistant Message & Summary Persistence

- Before persisting the assistant message or updating `(summary_text, summarized_until_message_id)`, lock the conversation row inside a short write transaction (`SELECT active_request_id FROM conversations WHERE id = :cid FOR UPDATE`) and verify `active_request_id == claim_id`.
- If ownership was lost, roll back immediately without writing the assistant message or modifying summary memory, returning `409 Conflict` / stale-lease error.

---

## 4. Safe `sequence_number` Allocation & Unique Constraint

- Every message stores a per-conversation monotonically increasing `sequence_number: Mapped[int]` (`nullable=False`) enforced by `UniqueConstraint("conversation_id", "sequence_number")`.
- Inside each short write transaction (user insert before `MainAgent`; assistant insert after `MainAgent`), lock the parent `conversations` row (`FOR UPDATE` with `active_request_id == claim_id`), compute `COALESCE(MAX(sequence_number), 0) + 1`, and insert the message.
- Chronological reads and watermark queries use `ORDER BY sequence_number ASC` and `sequence_number > watermark_seq`, so gaps from failed turns or deletions never break ordering or memory retrieval.

---

## 5. Failed & Interrupted Turn Handling

`messages` includes `turn_status: Mapped[str]` (`"processing" | "completed" | "failed"`):

1. **Complete Turn:** `user` message (`turn_status="completed"`) paired with its `assistant` reply (`turn_status="completed"`, `reply_to_message_id == user_msg.id`).
2. **Currently Processing Turn:** `user` message (`turn_status="processing"`) whose `request_id` matches a non-stale `conversations.active_request_id`.
3. **Failed or Interrupted Turn:** `user` message with `turn_status="failed"`, or `turn_status="processing"` left behind by a crashed/stale request.

- If `MainAgent` fails after the user message is committed, the user message remains safely stored in PostgreSQL with `turn_status="failed"` (never silently lost).

---

## 6. `request_id` Binding Between Conversation Claims & Messages

- `messages.request_id: Mapped[Optional[uuid.UUID]]` (indexed, nullable) stores the exact `claim_id` UUID written to `conversations.active_request_id`.
- Both the `user` message and its corresponding `assistant` message store the same `request_id`.
- During stale claim recovery, the system uses `previous_request_id` to mark **only** the incomplete user message matching `(conversation_id == cid, request_id == previous_request_id, role == "user", turn_status == "processing")` as `turn_status = "failed"`, without touching unrelated messages.

---

## 7. `reply_to_message_id` Relationship

- Assistant messages store `reply_to_message_id: Mapped[Optional[uuid.UUID]]` referencing the corresponding `user` message ID.
- Together with `request_id` and `turn_status`, this provides explicit, unambiguous pairing between user prompts and assistant replies.

---

## 8. Complete-Turn-Only Memory & Summary Rules

- **Watermark:** `conversations.summarized_until_message_id: Mapped[Optional[uuid.UUID]]` (plain nullable UUID, no FK) is resolved to its `sequence_number` within the same `conversation_id`.
- **Inclusion Rule:** Both the recent window (`MemoryService.build_context()`) and summary generation include **only** complete `(user, assistant)` pairs (`turn_status="completed"` with matching assistant reply). Failed or in-progress turns remain visible in full chat history (`GET /api/conversations/{id}/messages`) but are never summarized and never corrupt turn pairing.
- **Atomic Watermark Advancement:** Summary generation advances `summarized_until_message_id` **only** to the `assistant` message ID of the last summarized complete turn, updating `(summary_text, summarized_until_message_id)` atomically while fenced by `active_request_id == claim_id`. If summarization fails, the previous `summary_text` and `summarized_until_message_id` are preserved unchanged.

---

## 9. Relevant Database Schema Additions (Planned for Task 5.4)

- **`conversations`:** `id` (UUID PK), `user_id` (UUID FK → `users.id`, `ON DELETE CASCADE`, indexed), `title`, `summary_text` (`Text`, nullable), `summarized_until_message_id` (`Uuid`, nullable, no FK), `active_request_id` (`Uuid`, nullable), `processing_heartbeat_at` (`DateTime(timezone=True)`, nullable), `created_at`, `updated_at`.
- **`messages`:** `id` (UUID PK), `conversation_id` (UUID FK → `conversations.id`, `ON DELETE CASCADE`, indexed), `role` (`"user" | "assistant"`), `content` (`Text`), `citations_json` (`JSON`, nullable), `status` (`String(32)`, nullable), `sequence_number` (`Integer`, `nullable=False`, `UNIQUE (conversation_id, sequence_number)`), `turn_status` (`String(32)`, `nullable=False`), `request_id` (`Uuid`, nullable, indexed), `reply_to_message_id` (`Uuid`, nullable), `created_at`.

---

## 10. Integration Points Across Phase 5 Tasks

- **Task 5.4 (Conversation & Message Persistence):** Creates `conversations` and `messages` SQLAlchemy models, Alembic migration, `UNIQUE (conversation_id, sequence_number)`, atomic claim/heartbeat/release repository methods, and `request_id`-scoped stale recovery.
- **Task 5.5 (Conversation APIs):** Implements `POST /api/conversations/{conversation_id}/messages` with atomic claim → commit user message → `MainAgent` → fenced assistant insert → conditional `finally` release (`409 Conflict` on active claim or lost fence).
- **Task 5.6 (Memory Context Builder):** Builds `MemoryService.build_context()` using `sequence_number` ordering, watermark resolution, and complete-turn-only pairing.
- **Task 5.10 (Summary Memory Generation & Update):** Summarizes complete post-watermark turns and atomically updates `(summary_text, summarized_until_message_id)` under claim fencing.
- **Task 5.11 (Main Agent Integration):** Wires `conversation_context` and optional heartbeat callback through `MainAgent.run()` into `POST /api/conversations/{conversation_id}/messages`.

---

## 11. Final Approval & Roadmap Confirmation

- **Phase 5.1 Design Review:** Approved and finalized.
- **Roadmap Status:** The 13-task Phase 5 roadmap (**Tasks 5.1 – 5.13**) remains **unchanged** in scope and sequence:
  - `5.1` Existing Project Audit & Architecture Planning *(Complete)*
  - `5.2` User Model, Authentication & JWT (`PyJWT` + `pwdlib[argon2]`, `create_admin` CLI)
  - `5.3` Role-Based Authorization & Endpoint Protection (`/api/admin/documents/*`, `/api/agent/query`, `/api/chat/query`)
  - `5.4` Conversation & Message Persistence
  - `5.5` Conversation APIs
  - `5.6` Memory Context Builder
  - `5.7` Context-Aware Query Understanding
  - `5.8` Context-Aware Full RAG Tool & `RAGQueryService`
  - `5.9` Context-Aware Evaluator
  - `5.10` Summary Memory Generation & Update
  - `5.11` Main Agent Integration
  - `5.12` Simple Frontend Pages (Landing, User Dashboard, Admin Dashboard) & API Integration
  - `5.13` End-to-End Testing & Final Verification
