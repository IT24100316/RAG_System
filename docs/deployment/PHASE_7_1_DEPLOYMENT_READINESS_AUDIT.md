# Phase 7.1 — Production Authentication & Deployment Readiness Audit

**Project:** Advanced Agentic Text-based RAG System

**Audit Scope:** Read-only verification after Supabase test-user cleanup (`pwykpzqymestopnfsycm`)

---

## 1. Authentication Architecture Findings (`READY`)

- **Custom Node.js Authentication (Not Supabase Auth):** Authentication is implemented in `backend/node-api/src/modules/auth/` (`auth.routes.ts`, `auth.service.ts`, `password.service.ts`, `jwt.service.ts`, `auth.middleware.ts`, `user.repository.ts`) backed by Prisma (`public.users`).
- **Password Hashing (`READY`):** `password.service.ts` uses `argon2.argon2id` (`memoryCost: 65536`, `timeCost: 3`, `parallelism: 4`, `hashLength: 32`, `16`-byte random salt, standard PHC format).
- **JWT Generation & Verification (`READY`):** `jwt.service.ts` issues `HS256` JWTs containing strictly `sub`, `iat`, and `exp` claims (`JWT_SECRET_KEY >= 32` UTF-8 bytes, `ACCESS_TOKEN_EXPIRE_MINUTES=60`).
- **RBAC Enforcement (`READY`):** `createAuthenticateMiddleware()` verifies the JWT, loads the user row from PostgreSQL `public.users` (`isActive` check), and `requireAdmin` enforces `req.user.role === "admin"`.
- **Frontend Flow (`READY`):** `AuthContext.jsx`, `ProtectedRoute.jsx`, `RequireAdmin.jsx`, and `tokenStorage.js` use Bearer token authentication via `/api/auth/login` and `/api/auth/me` (no HTTP cookies).
- **No Hardcoded Credentials (`READY`):** No hardcoded production secrets or passwords exist in source code.

---

## 2. Existing Admin Login Readiness (`READY` / `NOT VERIFIED` Live)

- **Database Record (`READY`):** Verified `1` active admin user in `public.users` (`id: e0531983-35ac-406c-866f-d8c2776474df`, `role: "admin"`, `is_active: true`, `has_hash: true`, `hash_scheme: "argon2id"`).
- **Live Login (`NOT VERIFIED` in this read-only pass):** Live `/api/auth/login` was not executed because plaintext credentials are not stored in the repository; the same account was previously verified in Phase 5.13.4B and its hash/state remains unchanged.

---

## 3. Explanation of `auth.users = 0` (`READY`)

- Supabase `auth.users` has `0` rows because the application **does not use Supabase Auth**.
- All user identities, password hashes, and roles live exclusively in PostgreSQL `public.users` managed by Node/Prisma.
- Admin login does **not** require any record in `auth.users`.

---

## 4. Production Environment Variable Checklist (`NEEDS CONFIGURATION`)

*(Names, owning service, requirement status, and production action only — no secret values.)*

| Variable | Service | Required | Status |
| --- | --- | --- | --- |
| `VITE_API_BASE_URL` | Frontend (Vercel) | Required | `NEEDS CONFIGURATION` (Render Node API HTTPS URL) |
| `NODE_ENV` | Node API (Render) | Required | `NEEDS CONFIGURATION` (`production`) |
| `PORT` | Node API (Render) | Optional | `READY` (injected by Render, default `8000`) |
| `DATABASE_URL` | Node API (Render) | Required | `NEEDS CONFIGURATION` (Supabase Session Pooler URI, `postgresql://...`) |
| `PYTHON_AI_BASE_URL` | Node API (Render) | Required | `NEEDS CONFIGURATION` (Render Python AI URL) |
| `INTERNAL_API_KEY` | Node API & Python AI | Required | `NEEDS CONFIGURATION` (shared high-entropy secret) |
| `FRONTEND_ORIGIN` | Node API (Render) | Required | `NEEDS CONFIGURATION` (Vercel production origin `https://...`) |
| `JWT_SECRET_KEY` | Node API & Python AI | Required | `NEEDS CONFIGURATION` (`>= 32` UTF-8 bytes) |
| `JWT_ALGORITHM` | Node API & Python AI | Required | `READY` (`HS256`) |
| `ACCESS_TOKEN_EXPIRE_MINUTES` | Node API & Python AI | Optional | `READY` (`60`) |
| `CONVERSATION_LOCK_TIMEOUT_MINUTES` | Node API (Render) | Optional | `READY` (`5`) |
| `MEMORY_RECENT_TURNS_LIMIT` | Node API (Render) | Optional | `READY` (`6`) |
| `APP_ENV` | Python AI (Render) | Required | `NEEDS CONFIGURATION` (`production`) |
| `DEBUG` | Python AI (Render) | Required | `NEEDS CONFIGURATION` (`false`) |
| `LOG_LEVEL` | Python AI (Render) | Optional | `READY` (`INFO`) |
| `BACKEND_CORS_ORIGINS` | Python AI (Render) | Required | `NEEDS CONFIGURATION` (JSON array / comma list of allowed origins) |
| `DATABASE_URL` | Python AI (Render) | Required | `NEEDS CONFIGURATION` (`postgresql+psycopg://...` Session Pooler URI) |
| `DB_CONNECT_TIMEOUT` | Python AI (Render) | Optional | `READY` (`5`) |
| `SUPABASE_URL` | Python AI (Render) | Required | `NEEDS CONFIGURATION` (`https://pwykpzqymestopnfsycm.supabase.co`) |
| `SUPABASE_SERVICE_ROLE_KEY` | Python AI (Render) | Required | `NEEDS CONFIGURATION` (service-role key, backend only) |
| `SUPABASE_STORAGE_BUCKET` | Python AI (Render) | Required | `NEEDS CONFIGURATION` (`rag-documents-prod`) |
| `QDRANT_URL` | Python AI (Render) | Required | `NEEDS CONFIGURATION` (Qdrant Cloud cluster `https://...`) |
| `QDRANT_API_KEY` | Python AI (Render) | Required | `NEEDS CONFIGURATION` (Qdrant Cloud API key) |
| `QDRANT_COLLECTION_NAME` | Python AI (Render) | Required | `READY` (`document_chunks`) |
| `QDRANT_VECTOR_SIZE` | Python AI (Render) | Required | `READY` (`768`) |
| `QDRANT_DISTANCE_METRIC` | Python AI (Render) | Required | `READY` (`Cosine`) |
| `GEMINI_API_KEY` | Python AI (Render) | Required | `NEEDS CONFIGURATION` (Gemini API key) |
| `GEMINI_EMBEDDING_MODEL` | Python AI (Render) | Required | `READY` (`gemini-embedding-001`) |
| `GEMINI_LLM_MODEL` | Python AI (Render) | Required | `READY` (`gemini-3.5-flash-lite`) |
| `LLM_TEMPERATURE` | Python AI (Render) | Required | `READY` (`0.0`) |
| `RAG_TOP_K` | Python AI (Render) | Required | `READY` (`5`) |
| `RAG_SCORE_THRESHOLD` | Python AI (Render) | Required | `READY` (`0.60`) |
| `CHUNK_SIZE` / `CHUNK_OVERLAP` | Python AI (Render) | Required | `READY` (`300` / `50`) |

---

## 5. Storage Configuration Readiness (`READY` Code / `NEEDS CONFIGURATION` Bucket)

- `backend/python-ai/app/services/storage_service.py` reads `cfg.SUPABASE_STORAGE_BUCKET` directly from settings (no code changes needed to switch from `rag-documents-dev` to `rag-documents-prod`).
- Upload writes to `self.bucket`; download and delete resolve `document.storage_bucket` stored per document or fall back to `self.bucket`.
- Filenames are sanitized and keyed as `documents/{document_id}/{filename}`.
- **Required external action:** Create private bucket `rag-documents-prod` (`public: false`) in Supabase Storage and set `SUPABASE_STORAGE_BUCKET=rag-documents-prod` on Render.
- **Note:** The existing `1` dev `documents` row (`AI__ML_lecture_3.pdf`) references `rag-documents-dev` and local Qdrant vectors; production should ingest PDFs into `rag-documents-prod` + Qdrant Cloud.

---

## 6. Qdrant Cloud Configuration Readiness (`READY` Code / `NEEDS CONFIGURATION` Cluster)

- `backend/python-ai/app/services/qdrant_service.py` supports `QDRANT_URL` (`https://...`) + `QDRANT_API_KEY`, preserving `document_chunks`, `768` dimensions, `Cosine` distance, and `gemini-embedding-001`.
- `ensure_collection_exists()` creates the collection and payload indexes (`document_id`, `ingestion_run_id`) during document ingestion.
- **Required external action:** Provision Qdrant Cloud cluster + API key and index at least one PDF via `/admin` after deployment.

---

## 7. Render & Vercel Deployment Readiness

- **Vercel (`frontend/`):** `READY` — `frontend/vercel.json` SPA rewrite and `vite build` are in place; needs `VITE_API_BASE_URL` in Vercel.
- **Render Node API (`backend/node-api/`):** `READY` — `npm ci && npx prisma generate && npm run build` / `npm run start`, `/api/health`, `20 MB` upload limit enforced via `multer` and `express.json({ limit: "1mb" })`, `90s` agent timeout. Needs production env vars.
- **Render Python AI (`backend/python-ai/`):** `READY` — `.python-version` (`3.12.7`) and `requirements.txt` are in place; start with `uvicorn app.main:app --host 0.0.0.0 --port $PORT`, health check `/api/health`. Needs production env vars.
- **Render Free-Tier / DB Pool Considerations (`NEEDS CONFIGURATION` / `WARNING`):** Cold starts (30–60s on free tier) and Supabase Session Pooler `pool_size: 15` limit (observed in Phase 6.2).

---

## 8. Security Findings

- **Committed Secrets:** `READY` — None found in tracked/untracked repo files.
- **Internal API Protection:** `READY` — `require_internal_api_key` enforces `x-internal-api-key` on `/internal/*`.
- **Storage Access:** `READY` — Private buckets accessed server-side only via `SUPABASE_SERVICE_ROLE_KEY`.
- **CORS & Debug (`NEEDS CONFIGURATION`):** Ensure `FRONTEND_ORIGIN`, `BACKEND_CORS_ORIGINS`, and `DEBUG=false` are explicitly configured for production (never `*`).

---

## 9. Blockers Requiring Implementation

- **Code Blockers (`0`):** No application source code blockers found (`BLOCKED: 0`).
- **Remaining Operational Prerequisites (`NEEDS CONFIGURATION`):**
  1. Create `rag-documents-prod` private bucket in Supabase.
  2. Create Qdrant Cloud cluster and API key.
  3. Deploy Python AI & Node API on Render with production env vars.
  4. Deploy Frontend on Vercel with `VITE_API_BASE_URL`.
  5. Verify admin login on `/login`, upload/index production PDFs on `/admin`, and test `/chat`.

---

## 10. Recommended Next Implementation Phase

Proceed to **Phase 7.2 — External Production Provisioning & Deployment Execution** (create `rag-documents-prod`, provision Qdrant Cloud, deploy Render + Vercel services, and run live production smoke verification).
