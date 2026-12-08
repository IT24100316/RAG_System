# Phase 5.3 — Role-Based Authorization & Internal API Protection

**Project:** Advanced Agentic Text-based RAG System
**Phase Status:** Completed (via Phase 0 Migration & Node/Python Security Integration)
**Last Updated:** 2026-12-08

---

## A. Phase Overview

Phase 5.3 establishes **role-based access control (RBAC)** across all public endpoints and **service-to-service authentication** between the Node.js API Gateway and the Python FastAPI AI backend.

### Why It Matters
- **Least-Privilege Public Access:** Regular authenticated users can query the knowledge base (`/api/chat/query`, `/api/agent/query`), while knowledge-base management (`/api/admin/documents*`) is restricted strictly to active administrators.
- **Zero-Trust Internal Boundary:** Because the Python FastAPI backend executes expensive AI/LLM calls, vector operations, and destructive document deletions without user-facing JWTs, its `/internal/*` endpoints must reject unauthenticated callers that do not present the shared `X-Internal-API-Key`.
- **Architectural Fit:** Under the post-Phase-0 architecture documented in [PHASE_5_ARCHITECTURE_AND_ROADMAP.md](./PHASE_5_ARCHITECTURE_AND_ROADMAP.md), **Node.js** owns public authentication and RBAC, while **Python** enforces internal API-key protection on internal routes.

---

## B. Architecture and Responsibility

```mermaid
flowchart LR
    FE["React Frontend"] -->|"Bearer JWT\n/api/*"| Node["Node.js API Gateway\n(authenticate + requireAdmin)"]
    Node -->|"X-Internal-API-Key\n/internal/*"| Py["Python FastAPI AI Backend\n(require_internal_api_key)"]
```

| Layer | Phase 5.3 Responsibility |
| :--- | :--- |
| **React Frontend** | Attaches `Authorization: Bearer <token>` via `requestJson()`, derives UI role visibility from `GET /api/auth/me` (never decoding JWT claims), and enforces `ProtectedRoute` (`/chat`), `RequireAdmin` (`/admin`), and `GuestRoute` (`/login`, `/register`). |
| **Node.js API Gateway** | Sole public API entry point (`:8000`). Verifies HS256 JWTs, loads live `User` records from PostgreSQL via Prisma, enforces `authenticate` and `requireAdmin`, and forwards authorized requests to Python with `X-Internal-API-Key`. |
| **Python FastAPI AI Backend** | Protects internal AI and document lifecycle routes (`:8001/internal/*`) with `require_internal_api_key` using constant-time HMAC comparison (`hmac.compare_digest`). Does not own public user auth or RBAC. |

---

## C. RBAC Implementation

### User Roles
Defined in PostgreSQL (`users.role`) and [user.repository.ts](../backend/node-api/src/modules/auth/user.repository.ts):
- `user` (`USER_ROLES.USER`) — Default role assigned on public registration (`POST /api/auth/register`).
- `admin` (`USER_ROLES.ADMIN`) — Privileged role created only via the `npm run create-admin` CLI (`backend/node-api/src/scripts/createAdmin.ts`).

### Authorization Middleware ([auth.middleware.ts](../backend/node-api/src/middleware/auth.middleware.ts))
1. **`authenticate` (`createAuthenticateMiddleware`):**
   - Extracts `Authorization: Bearer <token>`.
   - Verifies the HS256 JWT (`sub`, `iat`, `exp`) using `JWT_SECRET_KEY`.
   - Validates `sub` is a UUID and queries PostgreSQL (`userRepository.findById(userId)`) to load the live user record.
   - Returns `401 Unauthorized` (`WWW-Authenticate: Bearer`) if the token is missing, malformed, expired, or the user does not exist.
   - Returns `403 Forbidden` if `user.isActive === false`.
   - Attaches `req.user` (`SafeUser`, excluding `passwordHash`).
2. **`requireAdmin`:**
   - Requires `req.user` (returns `401` if missing).
   - Checks `req.user.role === USER_ROLES.ADMIN` from the database-loaded user record (never from JWT claims).
   - Returns `403 Forbidden` (`"Administrator privileges required."`) for normal users or forged admin claims.

### Protected Public Endpoints (`backend/node-api/src/app.ts`)

| Endpoint | Access Level | Middleware |
| :--- | :--- | :--- |
| `GET /api/health` | Public | None |
| `POST /api/auth/register` | Public | None (assigns `role = "user"`) |
| `POST /api/auth/login` | Public | None |
| `GET /api/auth/me` | Authenticated User / Admin | `authenticate` |
| `POST /api/chat/query` | Authenticated User / Admin | `authenticate` |
| `POST /api/agent/query` | Authenticated User / Admin | `authenticate` |
| `GET /api/admin/documents` | Admin Only | `authenticate`, `requireAdmin` |
| `GET /api/admin/documents/:documentId` | Admin Only | `authenticate`, `requireAdmin` |
| `POST /api/admin/documents/upload` | Admin Only | `authenticate`, `requireAdmin` |
| `POST /api/admin/documents/:documentId/reindex` | Admin Only | `authenticate`, `requireAdmin` |
| `DELETE /api/admin/documents/:documentId` | Admin Only | `authenticate`, `requireAdmin` |

---

## D. Python Internal API Authentication

### Mechanism ([internal_auth.py](../backend/python-ai/app/core/internal_auth.py))
Python internal routers attach `dependencies=[Depends(require_internal_api_key)]` at the router level:
1. Reads `INTERNAL_API_KEY` from `Settings` (`backend/python-ai/app/core/config.py`). If unconfigured/blank, returns `503 Service Unavailable` (`"Internal authentication is not configured."`).
2. Extracts the `X-Internal-API-Key` HTTP header. If missing or blank, returns `401 Unauthorized` (`"Invalid or missing internal API key."`).
3. Compares the provided key and configured key using `hmac.compare_digest()` to prevent timing attacks; mismatches return `401 Unauthorized`.

### Node → Python Communication ([pythonAiClient.ts](../backend/node-api/src/lib/pythonAiClient.ts))
- `PythonAiClient` injects `X-Internal-API-Key` from `env.INTERNAL_API_KEY` on every JSON and multipart request to `PYTHON_AI_BASE_URL` (`http://127.0.0.1:8001`).
- Upstream `5xx` error messages are sanitized (`redactSecrets`) so internal keys and credentials are never leaked to public callers.

### Protected Python Internal Endpoints

| Endpoint | Router File | Auth Dependency |
| :--- | :--- | :--- |
| `GET /internal/health` | `backend/python-ai/app/api/routes/internal_ai.py` | `require_internal_api_key` |
| `POST /internal/chat/query` | `backend/python-ai/app/api/routes/internal_ai.py` | `require_internal_api_key` |
| `POST /internal/agent/query` | `backend/python-ai/app/api/routes/internal_ai.py` | `require_internal_api_key` |
| `POST /internal/documents/upload` | `backend/python-ai/app/api/routes/internal_documents.py` | `require_internal_api_key` |
| `POST /internal/documents/{document_id}/reindex` | `backend/python-ai/app/api/routes/internal_documents.py` | `require_internal_api_key` |
| `DELETE /internal/documents/{document_id}` | `backend/python-ai/app/api/routes/internal_documents.py` | `require_internal_api_key` |

---

## E. Implementation Details

| File | Responsibility |
| :--- | :--- |
| `backend/node-api/src/config/env.ts` | Validates `JWT_SECRET_KEY` (min 32 bytes), `JWT_ALGORITHM` (`HS256`), `ACCESS_TOKEN_EXPIRE_MINUTES`, `INTERNAL_API_KEY`, `PYTHON_AI_BASE_URL`. |
| `backend/node-api/src/middleware/auth.middleware.ts` | Implements `authenticate` (JWT + live DB user/active check) and `requireAdmin` (DB role check). |
| `backend/node-api/src/app.ts` | Mounts `/api/auth`, `/api/admin/documents`, `/api/chat`, `/api/agent`, and `/api/health` with appropriate middleware. |
| `backend/node-api/src/modules/chat/chat.routes.ts` | Protects `POST /api/chat/query` with `authenticate`. |
| `backend/node-api/src/modules/chat/agent.routes.ts` | Protects `POST /api/agent/query` with `authenticate`. |
| `backend/node-api/src/modules/documents/document.routes.ts` | Applies `router.use(authenticate, requireAdmin)` to all `/api/admin/documents*` routes. |
| `backend/node-api/src/lib/pythonAiClient.ts` | Sends authenticated internal requests (`X-Internal-API-Key`) and redacts secrets on error. |
| `backend/python-ai/app/core/internal_auth.py` | Enforces `X-Internal-API-Key` using constant-time `hmac.compare_digest`. |
| `backend/python-ai/app/api/routes/internal_ai.py` | Exposes protected `/internal/chat/query`, `/internal/agent/query`, and `/internal/health`. |
| `backend/python-ai/app/api/routes/internal_documents.py` | Exposes protected `/internal/documents/upload`, `/reindex`, and `DELETE`. |
| `frontend/src/components/ProtectedRoute.jsx` | Guards authenticated frontend routes (`/chat`). |
| `frontend/src/components/RequireAdmin.jsx` | Guards admin frontend route (`/admin`) using `isAdmin` from `AuthContext`. |

---

## F. Security Considerations

- **Public vs. Internal Separation:** React communicates only with Node (`:8000`); `INTERNAL_API_KEY` exists only in backend `.env` files and is never bundled into `frontend/`.
- **Stateless Token + Stateful DB Check:** JWTs carry only `sub`, `iat`, `exp` (no `role` claim), and `authenticate` re-reads `role` and `isActive` from PostgreSQL on every request so deactivated users or demoted admins lose access immediately.
- **Timing-Safe Internal Key Check:** Python compares `X-Internal-API-Key` via `hmac.compare_digest`.
- **Environment-Managed Secrets:** `JWT_SECRET_KEY` and `INTERNAL_API_KEY` are loaded from `.env` and validated at startup.
- **Known Limitations:**
  - Frontend route guards (`RequireAdmin`, `ProtectedRoute`) improve UX only; Node middleware remains the authoritative security boundary.
  - Legacy public Python routes (`documents.py`, `chat.py`, `agent.py`, `health.py`) remain mounted under `:8001/api/*` because `internal_documents.py` and `internal_ai.py` reuse shared execution helpers from them. These legacy routes are not the intended public API entry point in the new architecture—Node.js (`:8000`) is the sole intended public API gateway, and Python port `8001` must remain private and unexposed to untrusted public traffic in production.
  - No token revocation list or refresh-token rotation exists yet; logout clears the client's `sessionStorage` token.

---

## G. Testing and Verification

Automated unit and mocked integration tests passed. Live multi-server end-to-end verification was not performed as part of this preparation audit.

- **Node.js (`backend/node-api/`):**
  - `npm test` (`vitest run`): **73/73 passed** across **9/9 test files**, including:
    - `tests/auth.routes.test.ts` (12) — registration, login, `/api/auth/me`, inactive account `403`, forged JWT `role=admin` rejection.
    - `tests/auth.jwt.test.ts` (8) & `tests/auth.password.test.ts` (8) — HS256 JWT and Argon2id hashing.
    - `tests/createAdmin.cli.test.ts` (5) — admin CLI safety.
    - `tests/documents.read.test.ts` (9) & `tests/documents.mutations.test.ts` (8) — `401`/`403` RBAC and `X-Internal-API-Key` forwarding.
    - `tests/chat.gateway.test.ts` (6) — `authenticate` enforcement on `/api/chat/query` & `/api/agent/query`.
  - `npm run typecheck` & `npm run build`: **Passed** (`0` errors).
- **Python (`backend/python-ai/`):**
  - `.\.venv\Scripts\python.exe -m pytest tests/unit -q`: **209/209 passed**, including `tests/unit/test_internal_ai.py` and `tests/unit/test_internal_documents.py` (`X-Internal-API-Key` `401`/`503`/valid-key checks).
- **Frontend (`frontend/`):**
  - `node --test tests/*.test.mjs`: **51/51 passed** (including `tests/auth.test.mjs` and `tests/routeGuards.test.mjs`).
  - `npm run build`: **Passed**.

---

## H. Completion Summary

- **Completed:** DB-backed JWT authentication, `user`/`admin` RBAC across all public Node routes, `X-Internal-API-Key` protection across all Python internal routes, frontend auth/guards/role-based navigation, and automated unit and mocked integration test suites passed.
- **Known Limitations:** Legacy Python `/api/*` routes remain mounted internally until shared helpers are extracted (port `8001` must stay private), frontend guards are UX-only behind Node's authoritative RBAC, and logout is client-side (`sessionStorage` token removal) without a server-side token revocation list.
- **Intentionally Deferred (Phase 5.4+):** Conversation/message ownership, per-conversation locking, memory context building, and persistent chat history UI.

---

## I. Next Phase

**Phase 5.4 — Conversation & Message Persistence (Node.js + Prisma)** builds directly on Phase 5.3's authenticated `req.user.id` identity to add `conversations` and `messages` tables in PostgreSQL along with Phase 5.1 atomic locking, heartbeat renewal, fencing, and monotonic `sequence_number` allocation.
