import test from "node:test";
import assert from "node:assert/strict";

import {
  ApiError,
  requestJson,
  resetUnauthorizedState,
  setUnauthorizedHandler,
} from "../src/api/client.js";
import { AuthApiError, getCurrentUser, loginUser, registerUser } from "../src/api/auth.js";
import {
  deriveAuthFlags,
  hydrateAuthSession,
  performLogin,
} from "../src/context/authController.js";
import {
  ACCESS_TOKEN_STORAGE_KEY,
  clearStoredToken,
  getStoredToken,
  setStoredToken,
} from "../src/utils/tokenStorage.js";

function createMemorySessionStorage() {
  const store = new Map();
  return {
    getItem(key) {
      return store.has(key) ? store.get(key) : null;
    },
    setItem(key, value) {
      store.set(key, String(value));
    },
    removeItem(key) {
      store.delete(key);
    },
  };
}

function withSessionStorage(storage, fn) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    writable: true,
    value: storage,
  });
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (descriptor) {
        Object.defineProperty(globalThis, "sessionStorage", descriptor);
      } else {
        delete globalThis.sessionStorage;
      }
    });
}

function withMockFetch(handler, fn) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = handler;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      globalThis.fetch = originalFetch;
    });
}

// ---------------------------------------------------------------------------
// Token Management
// ---------------------------------------------------------------------------

test("tokenStorage stores, retrieves, clears, and handles missing tokens", () => {
  const storage = createMemorySessionStorage();
  assert.equal(getStoredToken(storage), null);

  assert.equal(setStoredToken("  jwt.token.value  ", storage), true);
  assert.equal(storage.getItem(ACCESS_TOKEN_STORAGE_KEY), "jwt.token.value");
  assert.equal(getStoredToken(storage), "jwt.token.value");

  assert.equal(setStoredToken("   ", storage), false);
  assert.equal(clearStoredToken(storage), true);
  assert.equal(getStoredToken(storage), null);
});

test("tokenStorage handles missing or throwing browser storage safely", () => {
  const brokenStorage = {
    getItem() {
      throw new Error("SecurityError");
    },
    setItem() {
      throw new Error("QuotaExceededError");
    },
    removeItem() {
      throw new Error("SecurityError");
    },
  };

  assert.equal(getStoredToken(brokenStorage), null);
  assert.equal(setStoredToken("abc", brokenStorage), false);
  assert.equal(clearStoredToken(brokenStorage), false);

  return withSessionStorage(undefined, () => {
    assert.equal(getStoredToken(), null);
    assert.equal(setStoredToken("abc"), false);
    assert.equal(clearStoredToken(), false);
  });
});

// ---------------------------------------------------------------------------
// API Client Authentication & 401 Handling
// ---------------------------------------------------------------------------

test("requestJson attaches Bearer token when present and omits when absent", async () => {
  const storage = createMemorySessionStorage();

  await withSessionStorage(storage, async () => {
    await withMockFetch(
      async (_url, opts) => {
        assert.equal(opts.headers.Authorization, undefined);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
      async () => {
        const res = await requestJson("/api/health");
        assert.deepEqual(res, { ok: true });
      }
    );

    setStoredToken("token-123");

    await withMockFetch(
      async (_url, opts) => {
        assert.equal(opts.headers.Authorization, "Bearer token-123");
        assert.equal(opts.headers["X-Custom"], "custom-val");
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
      async () => {
        await requestJson("/api/chat/query", {
          method: "POST",
          headers: { "X-Custom": "custom-val", "Content-Type": "application/json" },
          body: JSON.stringify({ question: "Hi" }),
        });
      }
    );

    // Preserves explicit Authorization header without overwriting.
    await withMockFetch(
      async (_url, opts) => {
        assert.equal(opts.headers.Authorization, "Bearer explicit-token");
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
      async () => {
        await requestJson("/api/auth/me", {
          headers: { Authorization: "Bearer explicit-token" },
        });
      }
    );

    // Preserves FormData without setting manual Content-Type while injecting Bearer token.
    const formData = new FormData();
    formData.append("file", new Blob(["%PDF-1.4"], { type: "application/pdf" }), "doc.pdf");
    await withMockFetch(
      async (_url, opts) => {
        assert.ok(opts.body instanceof FormData);
        assert.equal(opts.headers["Content-Type"], undefined);
        assert.equal(opts.headers.Authorization, "Bearer token-123");
        return new Response(JSON.stringify({ id: "doc-1" }), { status: 201 });
      },
      async () => {
        await requestJson("/api/admin/documents/upload", {
          method: "POST",
          body: formData,
        });
      }
    );
  });
});

test("requestJson triggers unauthorized callback on authenticated 401 but not on login 401", async () => {
  const storage = createMemorySessionStorage();
  let unauthorizedCalls = 0;

  const unsubscribe = setUnauthorizedHandler(async () => {
    unauthorizedCalls += 1;
    // Simulate a recursive 401 inside handler to verify re-entrancy guard.
    await withMockFetch(
      async () => new Response(JSON.stringify({ detail: "Expired" }), { status: 401 }),
      async () => {
        await assert.rejects(
          () => requestJson("/api/auth/me", { headers: { Authorization: "Bearer stale" } }),
          (err) => err instanceof ApiError && err.status === 401
        );
      }
    );
  });

  try {
    await withSessionStorage(storage, async () => {
      setStoredToken("valid-existing-token");

      // Incorrect password during login (skipAuth: true) must NOT clear existing session or fire handler.
      await withMockFetch(
        async (_url, opts) => {
          assert.equal(opts.headers.Authorization, undefined);
          return new Response(JSON.stringify({ detail: "Invalid email or password." }), {
            status: 401,
          });
        },
        async () => {
          await assert.rejects(
            () => loginUser({ email: "user@example.com", password: "wrong" }),
            (err) => err instanceof AuthApiError && err.status === 401
          );
        }
      );

      assert.equal(unauthorizedCalls, 0);
      assert.equal(getStoredToken(), "valid-existing-token");

      // Unauthenticated public request receiving 401 without Authorization header must NOT fire handler.
      await withMockFetch(
        async () => new Response(JSON.stringify({ detail: "Not authenticated." }), { status: 401 }),
        async () => {
          await assert.rejects(
            () => requestJson("/api/protected", { skipAuth: true }),
            (err) => err instanceof ApiError && err.status === 401
          );
        }
      );

      assert.equal(unauthorizedCalls, 0);
      assert.equal(getStoredToken(), "valid-existing-token");

      // Authenticated request receiving 401 MUST clear token and invoke handler once (no recursion).
      await withMockFetch(
        async (_url, opts) => {
          assert.equal(opts.headers.Authorization, "Bearer valid-existing-token");
          return new Response(JSON.stringify({ detail: "Token expired." }), { status: 401 });
        },
        async () => {
          await assert.rejects(
            () => requestJson("/api/chat/query", { method: "POST", body: "{}" }),
            (err) => err instanceof ApiError && err.status === 401
          );
        }
      );

      assert.equal(unauthorizedCalls, 1);
      assert.equal(getStoredToken(), null);
    });
  } finally {
    unsubscribe();
  }
});

// ---------------------------------------------------------------------------
// Auth API
// ---------------------------------------------------------------------------

test("auth API wrappers handle register, login, and getCurrentUser", async () => {
  const storage = createMemorySessionStorage();

  await withSessionStorage(storage, async () => {
    await withMockFetch(
      async (url, opts) => {
        const path = String(url);
        if (path.endsWith("/api/auth/register")) {
          assert.equal(opts.method, "POST");
          assert.equal(opts.headers.Authorization, undefined);
          const body = JSON.parse(opts.body);
          assert.deepEqual(body, {
            email: "alice@example.com",
            password: "password123",
            full_name: "Alice",
          });
          return new Response(
            JSON.stringify({
              id: "u-1",
              email: "alice@example.com",
              full_name: "Alice",
              role: "user",
              is_active: true,
              created_at: "2026-12-08T00:00:00Z",
            }),
            { status: 201 }
          );
        }

        if (path.endsWith("/api/auth/login")) {
          assert.equal(opts.method, "POST");
          assert.equal(opts.headers.Authorization, undefined);
          return new Response(
            JSON.stringify({
              access_token: "jwt-alice",
              token_type: "bearer",
              expires_in: 3600,
            }),
            { status: 200 }
          );
        }

        if (path.endsWith("/api/auth/me")) {
          assert.equal(opts.method, "GET");
          assert.equal(opts.headers.Authorization, "Bearer jwt-alice");
          return new Response(
            JSON.stringify({
              id: "u-1",
              email: "alice@example.com",
              full_name: "Alice",
              role: "user",
              is_active: true,
              created_at: "2026-12-08T00:00:00Z",
            }),
            { status: 200 }
          );
        }

        throw new Error(`Unexpected URL: ${url}`);
      },
      async () => {
        const registered = await registerUser({
          email: "  Alice@Example.com ",
          password: "password123",
          fullName: " Alice ",
        });
        assert.equal(registered.id, "u-1");

        const tokenRes = await loginUser({
          email: "alice@example.com",
          password: "password123",
        });
        assert.equal(tokenRes.access_token, "jwt-alice");

        const me = await getCurrentUser({ token: tokenRes.access_token });
        assert.equal(me.email, "alice@example.com");
      }
    );
  });
});

// ---------------------------------------------------------------------------
// AuthContext Controller & State Transitions
// ---------------------------------------------------------------------------

test("AuthContext hydration handles missing token, valid token, and invalid token cleanup", async () => {
  const storage = createMemorySessionStorage();

  await withSessionStorage(storage, async () => {
    // 1. No token -> unauthenticated immediately
    let state = { user: { id: "stale" }, token: "stale", loading: true };
    await hydrateAuthSession({
      readToken: getStoredToken,
      clearToken: clearStoredToken,
      fetchCurrentUser: getCurrentUser,
      onAuthenticated: (user, token) => {
        state.user = user;
        state.token = token;
      },
      onUnauthenticated: () => {
        state.user = null;
        state.token = null;
      },
      onComplete: () => {
        state.loading = false;
      },
    });
    assert.deepEqual(state, { user: null, token: null, loading: false });

    // 2. Valid token -> hydrates user from /api/auth/me
    setStoredToken("valid-admin-token");
    await withMockFetch(
      async () =>
        new Response(
          JSON.stringify({
            id: "admin-1",
            email: "admin@example.com",
            full_name: "Admin",
            role: "admin",
            is_active: true,
            created_at: "2026-12-08T00:00:00Z",
          }),
          { status: 200 }
        ),
      async () => {
        state = { user: null, token: null, loading: true };
        await hydrateAuthSession({
          readToken: getStoredToken,
          clearToken: clearStoredToken,
          fetchCurrentUser: getCurrentUser,
          onAuthenticated: (user, token) => {
            state.user = user;
            state.token = token;
          },
          onUnauthenticated: () => {
            state.user = null;
            state.token = null;
          },
          onComplete: () => {
            state.loading = false;
          },
        });
        assert.equal(state.loading, false);
        assert.equal(state.token, "valid-admin-token");
        assert.equal(state.user.role, "admin");
        assert.deepEqual(deriveAuthFlags(state.user, state.token), {
          isAuthenticated: true,
          isAdmin: true,
        });
      }
    );

    // 3. Invalid/expired token -> clears stored token and resets state
    await withMockFetch(
      async () => new Response(JSON.stringify({ detail: "Invalid token" }), { status: 401 }),
      async () => {
        state = { user: null, token: "valid-admin-token", loading: true };
        await hydrateAuthSession({
          readToken: getStoredToken,
          clearToken: clearStoredToken,
          fetchCurrentUser: getCurrentUser,
          onAuthenticated: (user, token) => {
            state.user = user;
            state.token = token;
          },
          onUnauthenticated: () => {
            state.user = null;
            state.token = null;
          },
          onComplete: () => {
            state.loading = false;
          },
        });
        assert.equal(state.loading, false);
        assert.equal(state.user, null);
        assert.equal(state.token, null);
        assert.equal(getStoredToken(), null);
      }
    );
  });
});

test("AuthContext login handles success, login failure, and /api/auth/me failure", async () => {
  const storage = createMemorySessionStorage();

  await withSessionStorage(storage, async () => {
    let state = { user: null, token: null };
    const reset = () => {
      clearStoredToken();
      state = { user: null, token: null };
    };

    // 1. Login success
    await withMockFetch(
      async (url) => {
        if (String(url).endsWith("/api/auth/login")) {
          return new Response(
            JSON.stringify({ access_token: "user-jwt", token_type: "bearer", expires_in: 3600 }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            id: "u-2",
            email: "user@example.com",
            full_name: null,
            role: "user",
            is_active: true,
            created_at: "2026-12-08T00:00:00Z",
          }),
          { status: 200 }
        );
      },
      async () => {
        const user = await performLogin({
          email: "user@example.com",
          password: "secret",
          authenticate: loginUser,
          saveToken: setStoredToken,
          fetchCurrentUser: getCurrentUser,
          onAuthenticated: (u, t) => {
            state = { user: u, token: t };
          },
          onReset: reset,
        });
        assert.equal(user.role, "user");
        assert.equal(getStoredToken(), "user-jwt");
        assert.deepEqual(deriveAuthFlags(state.user, state.token), {
          isAuthenticated: true,
          isAdmin: false,
        });
      }
    );

    // 2. Logout clears token and state
    reset();
    assert.equal(getStoredToken(), null);
    assert.deepEqual(deriveAuthFlags(state.user, state.token), {
      isAuthenticated: false,
      isAdmin: false,
    });

    // 3. Login failure (wrong password)
    await withMockFetch(
      async () => new Response(JSON.stringify({ detail: "Invalid credentials" }), { status: 401 }),
      async () => {
        await assert.rejects(
          () =>
            performLogin({
              email: "user@example.com",
              password: "wrong",
              authenticate: loginUser,
              saveToken: setStoredToken,
              fetchCurrentUser: getCurrentUser,
              onAuthenticated: (u, t) => {
                state = { user: u, token: t };
              },
              onReset: reset,
            }),
          (err) => err instanceof AuthApiError && err.status === 401
        );
        assert.equal(getStoredToken(), null);
        assert.equal(state.user, null);
      }
    );

    // 4. Failed /api/auth/me after successful token issuance clears newly stored token
    await withMockFetch(
      async (url) => {
        if (String(url).endsWith("/api/auth/login")) {
          return new Response(
            JSON.stringify({ access_token: "ephemeral-jwt", token_type: "bearer", expires_in: 3600 }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ detail: "Account disabled" }), { status: 403 });
      },
      async () => {
        await assert.rejects(
          () =>
            performLogin({
              email: "user@example.com",
              password: "secret",
              authenticate: loginUser,
              saveToken: setStoredToken,
              fetchCurrentUser: getCurrentUser,
              onAuthenticated: (u, t) => {
                state = { user: u, token: t };
              },
              onReset: reset,
            }),
          (err) => err instanceof AuthApiError && err.status === 403
        );
        assert.equal(getStoredToken(), null);
        assert.equal(state.user, null);
        assert.equal(state.token, null);
      }
    );
  });
});

// ---------------------------------------------------------------------------
// Audit Fixes: Storage Failures, Races, Explicit Auth, Concurrent 401s
// ---------------------------------------------------------------------------

test("performLogin rejects and stays unauthenticated when sessionStorage persistence fails", async () => {
  const throwingStorage = {
    getItem() {
      return null;
    },
    setItem() {
      throw new Error("QuotaExceededError");
    },
    removeItem() {},
  };

  await withSessionStorage(throwingStorage, async () => {
    let state = { user: null, token: null };
    let meCalled = false;

    await withMockFetch(
      async (url) => {
        if (String(url).endsWith("/api/auth/login")) {
          return new Response(
            JSON.stringify({
              access_token: "secret-jwt-token",
              token_type: "bearer",
              expires_in: 3600,
            }),
            { status: 200 }
          );
        }
        meCalled = true;
        return new Response("{}", { status: 200 });
      },
      async () => {
        await assert.rejects(
          () =>
            performLogin({
              email: "user@example.com",
              password: "super-secret-password",
              authenticate: loginUser,
              saveToken: setStoredToken,
              fetchCurrentUser: getCurrentUser,
              onAuthenticated: (u, t) => {
                state = { user: u, token: t };
              },
              onReset: () => {
                clearStoredToken();
                state = { user: null, token: null };
              },
            }),
          (err) =>
            err instanceof AuthApiError &&
            /persist authentication session/i.test(err.message) &&
            !err.message.includes("secret-jwt-token") &&
            !err.message.includes("super-secret-password")
        );

        assert.equal(meCalled, false);
        assert.deepEqual(state, { user: null, token: null });
        assert.equal(getStoredToken(), null);
      }
    );
  });
});

test("session epoch prevents slow hydration from overwriting login or logout", async () => {
  const storage = createMemorySessionStorage();

  await withSessionStorage(storage, async () => {
    // Case A: Slow hydration resolves after a newer login
    let epoch = 0;
    let state = { user: null, token: null, loading: true };
    let resolveHydrationFetch;

    setStoredToken("stale-token");
    const hydrationEpochA = epoch;
    const slowHydrationPromise = hydrateAuthSession({
      readToken: getStoredToken,
      clearToken: clearStoredToken,
      fetchCurrentUser: () =>
        new Promise((resolve) => {
          resolveHydrationFetch = resolve;
        }),
      isCurrentSession: () => epoch === hydrationEpochA,
      onAuthenticated: (u, t) => {
        state.user = u;
        state.token = t;
      },
      onUnauthenticated: () => {
        state.user = null;
        state.token = null;
      },
      onComplete: () => {
        state.loading = false;
      },
    });

    // Newer login completes before hydration settles
    epoch += 1;
    const loginEpoch = epoch;
    await withMockFetch(
      async (url) => {
        if (String(url).endsWith("/api/auth/login")) {
          return new Response(
            JSON.stringify({ access_token: "fresh-jwt", token_type: "bearer", expires_in: 3600 }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({ id: "u-new", email: "new@example.com", role: "admin" }),
          { status: 200 }
        );
      },
      async () => {
        await performLogin({
          email: "new@example.com",
          password: "secret",
          authenticate: loginUser,
          saveToken: setStoredToken,
          fetchCurrentUser: getCurrentUser,
          isCurrentSession: () => epoch === loginEpoch,
          onAuthenticated: (u, t) => {
            state = { ...state, user: u, token: t };
          },
          onReset: () => {
            clearStoredToken();
            state = { ...state, user: null, token: null };
          },
        });
      }
    );

    // Now stale hydration resolves with old user
    resolveHydrationFetch({ id: "u-old", email: "old@example.com", role: "user" });
    const resA = await slowHydrationPromise;
    assert.equal(resA.stale, true);
    assert.equal(state.user.id, "u-new");
    assert.equal(state.token, "fresh-jwt");
    assert.equal(getStoredToken(), "fresh-jwt");

    // Case B: Slow hydration rejects after a newer login -> must not clear fresh token
    let rejectHydrationFetch;
    const hydrationEpochB = epoch;
    const slowRejectHydration = hydrateAuthSession({
      readToken: () => "stale-token-2",
      clearToken: clearStoredToken,
      fetchCurrentUser: () =>
        new Promise((_resolve, reject) => {
          rejectHydrationFetch = reject;
        }),
      isCurrentSession: () => epoch === hydrationEpochB,
      onAuthenticated: (u, t) => {
        state = { ...state, user: u, token: t };
      },
      onUnauthenticated: () => {
        state = { ...state, user: null, token: null };
      },
    });

    epoch += 1;
    setStoredToken("fresh-jwt-2");
    state = { user: { id: "u-new-2", role: "user" }, token: "fresh-jwt-2", loading: false };
    rejectHydrationFetch(new AuthApiError("Expired", { status: 401 }));
    const resB = await slowRejectHydration;
    assert.equal(resB.stale, true);
    assert.equal(state.user.id, "u-new-2");
    assert.equal(getStoredToken(), "fresh-jwt-2");

    // Case C: Slow hydration resolves/rejects after logout -> must remain logged out
    let resolveLogoutRace;
    const hydrationEpochC = epoch;
    const slowLogoutRace = hydrateAuthSession({
      readToken: () => "token-before-logout",
      clearToken: clearStoredToken,
      fetchCurrentUser: () =>
        new Promise((resolve) => {
          resolveLogoutRace = resolve;
        }),
      isCurrentSession: () => epoch === hydrationEpochC,
      onAuthenticated: (u, t) => {
        state = { ...state, user: u, token: t };
      },
      onUnauthenticated: () => {
        state = { ...state, user: null, token: null };
      },
    });

    epoch += 1;
    clearStoredToken();
    state = { user: null, token: null, loading: false };
    resolveLogoutRace({ id: "u-old", email: "old@example.com", role: "user" });
    const resC = await slowLogoutRace;
    assert.equal(resC.stale, true);
    assert.equal(state.user, null);
    assert.equal(state.token, null);
    assert.equal(getStoredToken(), null);
  });
});

test("requestJson preserves lowercase authorization and ignores non-Bearer 401s", async () => {
  const storage = createMemorySessionStorage();
  let unauthorizedCount = 0;
  const unsubscribe = setUnauthorizedHandler(() => {
    unauthorizedCount += 1;
  });

  try {
    await withSessionStorage(storage, async () => {
      setStoredToken("active-session-jwt");

      // Lowercase explicit authorization header is preserved without injecting uppercase Authorization
      await withMockFetch(
        async (_url, opts) => {
          assert.equal(opts.headers.authorization, "Bearer custom-lowercase");
          assert.equal(opts.headers.Authorization, undefined);
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
        async () => {
          await requestJson("/api/auth/me", {
            headers: { authorization: "Bearer custom-lowercase" },
          });
        }
      );

      // Empty, undefined, malformed Bearer, and Basic auth returning 401 must NOT clear stored session
      for (const badHeader of ["", undefined, "Bearer   ", "Basic dXNlcjpwYXNz", "Token xyz"]) {
        await withMockFetch(
          async () => new Response(JSON.stringify({ detail: "Unauthorized" }), { status: 401 }),
          async () => {
            await assert.rejects(
              () =>
                requestJson("/api/protected", {
                  headers: { Authorization: badHeader },
                }),
              (err) => err instanceof ApiError && err.status === 401
            );
          }
        );
      }

      assert.equal(unauthorizedCount, 0);
      assert.equal(getStoredToken(), "active-session-jwt");
    });
  } finally {
    unsubscribe();
  }
});

test("concurrent 401s invalidate session once and allow a later session to trigger 401", async () => {
  const storage = createMemorySessionStorage();
  let unauthorizedCount = 0;
  const unsubscribe = setUnauthorizedHandler(() => {
    unauthorizedCount += 1;
  });

  try {
    await withSessionStorage(storage, async () => {
      // Session 1: two concurrent authenticated requests both receive 401
      setStoredToken("session-1-jwt");
      await withMockFetch(
        async () => new Response(JSON.stringify({ detail: "Expired" }), { status: 401 }),
        async () => {
          const results = await Promise.allSettled([
            requestJson("/api/chat/query", { method: "POST", body: "{}" }),
            requestJson("/api/admin/documents"),
          ]);
          assert.equal(results[0].status, "rejected");
          assert.equal(results[1].status, "rejected");
        }
      );

      assert.equal(unauthorizedCount, 1);
      assert.equal(getStoredToken(), null);

      // Session 2: genuinely new session starts via performLogin (reusing same token string) -> 401 must trigger again
      await withMockFetch(
        async (url) => {
          if (String(url).endsWith("/api/auth/login")) {
            return new Response(
              JSON.stringify({ access_token: "session-1-jwt", token_type: "bearer", expires_in: 3600 }),
              { status: 200 }
            );
          }
          if (String(url).endsWith("/api/auth/me")) {
            return new Response(
              JSON.stringify({ id: "u-1", email: "user@example.com", role: "user" }),
              { status: 200 }
            );
          }
          return new Response(JSON.stringify({ detail: "Expired again" }), { status: 401 });
        },
        async () => {
          await performLogin({
            email: "user@example.com",
            password: "secret",
            authenticate: loginUser,
            saveToken: setStoredToken,
            fetchCurrentUser: getCurrentUser,
            onAuthenticated: () => {},
            onReset: () => {
              clearStoredToken();
            },
          });

          await assert.rejects(
            () => requestJson("/api/chat/query", { method: "POST", body: "{}" }),
            (err) => err instanceof ApiError && err.status === 401
          );
        }
      );

      assert.equal(unauthorizedCount, 2);
      assert.equal(getStoredToken(), null);
    });
  } finally {
    resetUnauthorizedState();
    unsubscribe();
  }
});

test("concurrent explicit-Bearer 401s with interleaved public 200 invoke handler only once, and new same-token session triggers 401", async () => {
  const storage = createMemorySessionStorage();
  let unauthorizedCount = 0;
  const unsubscribe = setUnauthorizedHandler(() => {
    unauthorizedCount += 1;
  });

  resetUnauthorizedState();

  try {
    await withSessionStorage(storage, async () => {
      let releaseSecond401;
      const second401Gate = new Promise((resolve) => {
        releaseSecond401 = resolve;
      });
      let reqCounter = 0;

      // R1 and R2 both use explicit Authorization: Bearer tok-1; unrelated /api/health 200 arrives before R2 settles
      await withMockFetch(
        async (url) => {
          if (String(url).endsWith("/api/health")) {
            return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
          }
          reqCounter += 1;
          if (reqCounter === 1) {
            return new Response(JSON.stringify({ detail: "Expired" }), { status: 401 });
          }
          await second401Gate;
          return new Response(JSON.stringify({ detail: "Expired" }), { status: 401 });
        },
        async () => {
          const r1Promise = requestJson("/api/auth/me", {
            headers: { Authorization: "Bearer tok-1" },
          }).catch((err) => err);

          const r2Promise = requestJson("/api/chat/query", {
            method: "POST",
            headers: { Authorization: "Bearer tok-1" },
            body: "{}",
          }).catch((err) => err);

          const r1Err = await r1Promise;
          assert.equal(r1Err.status, 401);
          assert.equal(unauthorizedCount, 1);

          // Unrelated public 200 arrives before R2 processes its 401
          const health = await requestJson("/api/health", { skipAuth: true });
          assert.deepEqual(health, { status: "ok" });

          releaseSecond401();
          const r2Err = await r2Promise;
          assert.equal(r2Err.status, 401);
          assert.equal(unauthorizedCount, 1);
        }
      );

      // Genuinely new session via performLogin reusing exact same token "tok-1" must trigger its own 401 callback
      await withMockFetch(
        async (url) => {
          if (String(url).endsWith("/api/auth/login")) {
            return new Response(
              JSON.stringify({ access_token: "tok-1", token_type: "bearer", expires_in: 3600 }),
              { status: 200 }
            );
          }
          if (String(url).endsWith("/api/auth/me")) {
            return new Response(
              JSON.stringify({ id: "u-1", email: "user@example.com", role: "user" }),
              { status: 200 }
            );
          }
          return new Response(JSON.stringify({ detail: "Expired in new session" }), { status: 401 });
        },
        async () => {
          await performLogin({
            email: "user@example.com",
            password: "secret",
            authenticate: loginUser,
            saveToken: setStoredToken,
            fetchCurrentUser: getCurrentUser,
            onAuthenticated: () => {},
            onReset: () => {
              clearStoredToken();
            },
          });

          await assert.rejects(
            () =>
              requestJson("/api/chat/query", {
                method: "POST",
                headers: { Authorization: "Bearer tok-1" },
                body: "{}",
              }),
            (err) => err instanceof ApiError && err.status === 401
          );
          assert.equal(unauthorizedCount, 2);
        }
      );
    });
  } finally {
    resetUnauthorizedState();
    unsubscribe();
  }
});

test("old unsubscribe function does not remove a newer unauthorized handler", async () => {
  const storage = createMemorySessionStorage();
  let firstCalls = 0;
  let secondCalls = 0;

  const unsubscribeFirst = setUnauthorizedHandler(() => {
    firstCalls += 1;
  });
  const unsubscribeSecond = setUnauthorizedHandler(() => {
    secondCalls += 1;
  });

  // Calling stale cleanup must NOT remove the newer handler
  unsubscribeFirst();

  try {
    await withSessionStorage(storage, async () => {
      setStoredToken("jwt-check");
      await withMockFetch(
        async () => new Response(JSON.stringify({ detail: "Expired" }), { status: 401 }),
        async () => {
          await assert.rejects(
            () => requestJson("/api/chat/query", { method: "POST", body: "{}" }),
            (err) => err instanceof ApiError && err.status === 401
          );
        }
      );
      assert.equal(firstCalls, 0);
      assert.equal(secondCalls, 1);
    });
  } finally {
    unsubscribeSecond();
  }
});
