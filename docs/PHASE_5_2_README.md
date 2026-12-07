# Phase 5.2 – User Model, Authentication & JWT

**Project:** Advanced Agentic Text-based RAG System  
**Phase Status:** Completed (Tasks 5.2.1 – 5.2.8 Implemented & Verified)  
**Last Updated:** 2026-12-07

---

## 1. Phase 5.2 Objective

Implement the foundational backend authentication layer: the `users` PostgreSQL model and Alembic migration, Argon2id password hashing, `PyJWT` access-token creation/validation, user repository, public user registration, user login, database-backed `get_current_user` and `require_admin` FastAPI dependencies, `GET /api/auth/me`, and a one-time `create_admin` CLI script.

---

## 2. User Model & Database Migration

- **Model:** [user.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/models/user.py) (exported in [models/__init__.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/models/__init__.py)).
  - `UserRole(str, Enum)`: `USER = "user"`, `ADMIN = "admin"`.
  - `User(Base)` (`__tablename__ = "users"`): `id` (`Uuid`, PK), `email` (`String(255)`, unique, indexed), `password_hash` (`String(255)`), `full_name` (`String(255)`, nullable), `role` (`String(32)`, default `"user"`, indexed), `is_active` (`Boolean`, default `True`), `created_at` & `updated_at` (`DateTime(timezone=True)`).
- **Alembic Migration:** [fd1bfc96d1bd_create_users_table.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/alembic/versions/fd1bfc96d1bd_create_users_table.py) (`down_revision = 'dbd60b2f3154'`), applied cleanly to PostgreSQL (`fd1bfc96d1bd (head)`).

---

## 3. Password Hashing Architecture

- Implemented in [security.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/core/security.py) using `pwdlib.PasswordHash.recommended()` (Argon2id with per-hash random salt).
- `hash_password(password: str) -> str`: rejects empty/non-string inputs with `ValueError`.
- `verify_password(plain_password: str, hashed_password: str) -> bool`: returns `False` safely for wrong passwords, empty inputs, or malformed hashes without leaking sensitive details.

---

## 4. JWT Architecture

- Implemented in [security.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/core/security.py) using `PyJWT==2.15.1`.
- `create_access_token(subject, expires_delta=None, *, settings=None)` encodes only `sub` (user UUID string), `iat`, and `exp` (no role/permission claims).
- `decode_access_token(token, *, settings=None)` restricts decoding to the configured HMAC algorithm (`HS256` default; supported set `HS256 | HS384 | HS512`), requires `sub`, `iat`, and `exp`, validates expiration, and raises `TokenError` on invalid/expired/missing-secret tokens.

---

## 5. Registration Workflow (`POST /api/auth/register`)

- Implemented in [auth.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/api/routes/auth.py) with `RegisterRequest` / `UserResponse` ([schemas/auth.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/schemas/auth.py)) and [user_repository.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/repositories/user_repository.py).
- Validates email format + normalizes `strip().lower()`, enforces password length `8–128` (non-blank), checks duplicate email (`409 Conflict`), hashes with Argon2id, always assigns `role="user"` server-side, and returns HTTP `201 Created` with `UserResponse` (no `password_hash`).

---

## 6. Login Workflow (`POST /api/auth/login`)

- Validates `LoginRequest`, normalizes email, looks up user via `UserRepository.get_by_email()`, verifies Argon2 hash via `verify_password()`.
- Returns identical generic HTTP `401 Unauthorized` (`"Invalid email or password."`) for unknown email or wrong password, HTTP `403 Forbidden` for inactive accounts, and HTTP `200 OK` with `TokenResponse` (`access_token`, `token_type="bearer"`, `expires_in=ACCESS_TOKEN_EXPIRE_MINUTES * 60`).

---

## 7. `get_current_user` & `require_admin` Dependencies

- **`get_current_user`** ([security.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/core/security.py)): Extracts bearer token via `OAuth2PasswordBearer(tokenUrl="/api/auth/login", auto_error=False)`, validates JWT via `decode_access_token()`, parses UUID `sub`, loads the live `User` from PostgreSQL via `UserRepository.get_by_id()`, rejects missing/invalid/expired/unknown tokens with HTTP `401` + `WWW-Authenticate: Bearer`, rejects inactive users with HTTP `403`, and returns the SQLAlchemy `User`.
- **`require_admin`**: Depends on `get_current_user`, checks live DB `current_user.role == UserRole.ADMIN.value` (never trusting JWT role claims), and raises HTTP `403` for non-admins.
- Updated `http_exception_handler` in [main.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/main.py#L74-L81) to forward `headers=exc.headers` so `WWW-Authenticate: Bearer` is preserved.

---

## 8. `GET /api/auth/me`

- Protected by `Depends(get_current_user)`; returns `UserResponse.model_validate(current_user)` (never exposing `password_hash`).

---

## 9. Admin CLI Usage (`python -m app.scripts.create_admin`)

- Implemented in [create_admin.py](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/app/scripts/create_admin.py).
- Prompts interactively for email, optional full name, and password + confirmation via `getpass.getpass()`, validates email/password matching registration rules, hashes with Argon2id, creates an active `role="admin"` user via `UserRepository.create_user()`, rejects duplicate emails without modifying or promoting existing users, never prints plaintext passwords or DB secrets, and always closes `db` in `finally`.

---

## 10. Security Decisions

- Argon2id (`pwdlib[argon2]`) with per-hash random salts; zero plaintext password storage or logging.
- JWT carries only `sub`, `iat`, `exp`; authorization always reads live `role` and `is_active` from PostgreSQL.
- Public registration strictly assigns `role="user"` and ignores any client-supplied role.
- Identical generic `401` messages prevent email enumeration on login and internal token-error leakage on `/me`.

---

## 11. API Endpoints & Status Codes

| Endpoint | Auth | Success | Error Codes |
|---|---|---|---|
| `POST /api/auth/register` | Public | `201 Created` (`UserResponse`) | `409` duplicate email, `422` validation |
| `POST /api/auth/login` | Public | `200 OK` (`TokenResponse`) | `401` invalid credentials, `403` inactive, `422` validation, `503` missing JWT secret |
| `GET /api/auth/me` | Bearer JWT | `200 OK` (`UserResponse`) | `401` missing/invalid/expired/unknown (`WWW-Authenticate: Bearer`), `403` inactive |

---

## 12. Dependencies Added / Pinned ([requirements.txt](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/requirements.txt))

- `pwdlib[argon2]==0.4.2` (`argon2-cffi==25.1.0`, `argon2-cffi-bindings==26.2.0`)
- `PyJWT==2.15.1`

---

## 13. Testing Results

- **Phase 5.2 Targeted Unit Tests** (`test_user_model.py`, `test_security.py`, `test_auth_registration.py`, `test_auth_login.py`, `test_auth_dependencies.py`, `test_create_admin.py`): **27 passed, 0 failed, 0 skipped** (in `5.26s`).
- **Full Backend Unit Test Suite** (`tests/unit`): **219 passed, 0 failed, 0 skipped** (in `10.56s`; all existing RAG, Agent, and Document tests pass).

---

## 14. Important Environment Configuration

Add to `backend/.env` (placeholders documented in [backend/.env.example](file:///d:/EDUCATION/SLIIT/project/RAG_System/backend/.env.example)):

```env
JWT_SECRET_KEY=<strong-random-secret-at-least-32-bytes>
JWT_ALGORITHM=HS256
ACCESS_TOKEN_EXPIRE_MINUTES=60
```

---

## 15. Phase 5.2 Completion Summary

Phase 5.2 is complete: `users` table migrated to PostgreSQL, Argon2id hashing and `PyJWT` service implemented, `/api/auth/register`, `/api/auth/login`, `/api/auth/me`, `get_current_user`, `require_admin`, and `python -m app.scripts.create_admin` implemented and verified with **219 passing unit tests**.

---

## 16. Intentionally Left for Phase 5.3+

- **Phase 5.3 (Not Yet Implemented):** Applying `Depends(require_admin)` to `/api/admin/documents/*` and `Depends(get_current_user)` to `/api/agent/query` and `/api/chat/query`.
- **Phase 5.4 – 5.13 (Not Yet Implemented):** `conversations`/`messages` persistence with Phase 5.1 concurrency design, `MemoryService`, context-aware agent/RAG updates, and frontend Auth/Dashboard pages.
