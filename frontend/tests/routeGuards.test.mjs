import test from "node:test";
import assert from "node:assert/strict";

import { ApiError, requestJson, resetUnauthorizedState, setUnauthorizedHandler } from "../src/api/client.js";
import { loginUser } from "../src/api/auth.js";
import { handleUnauthorizedSession } from "../src/context/authController.js";
import { executeLoginSubmission } from "../src/utils/authFormHelpers.js";
import {
  evaluateGuestRoute,
  evaluateProtectedRoute,
  evaluateRequireAdmin,
  getVisibleNavItems,
  sanitizeReturnTo,
} from "../src/utils/routeHelpers.js";
import { clearStoredToken, getStoredToken, setStoredToken } from "../src/utils/tokenStorage.js";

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

test("evaluateProtectedRoute waits while loading, redirects unauthenticated /chat, and allows authenticated", () => {
  assert.deepEqual(
    evaluateProtectedRoute({
      loading: true,
      isAuthenticated: false,
      location: { pathname: "/chat", search: "", hash: "" },
    }),
    { action: "loading" }
  );

  assert.deepEqual(
    evaluateProtectedRoute({
      loading: false,
      isAuthenticated: false,
      location: { pathname: "/chat", search: "?tab=1", hash: "" },
    }),
    {
      action: "redirect",
      to: "/login",
      state: { from: "/chat?tab=1" },
    }
  );

  assert.deepEqual(
    evaluateProtectedRoute({
      loading: false,
      isAuthenticated: true,
      location: { pathname: "/chat", search: "", hash: "" },
    }),
    { action: "allow" }
  );
});

test("evaluateRequireAdmin waits while loading, redirects unauthenticated, denies normal users, and allows admins", () => {
  assert.deepEqual(
    evaluateRequireAdmin({
      loading: true,
      isAuthenticated: false,
      isAdmin: false,
      location: { pathname: "/admin", search: "", hash: "" },
    }),
    { action: "loading" }
  );

  assert.deepEqual(
    evaluateRequireAdmin({
      loading: false,
      isAuthenticated: false,
      isAdmin: false,
      location: { pathname: "/admin", search: "", hash: "" },
    }),
    {
      action: "redirect",
      to: "/login",
      state: { from: "/admin" },
    }
  );

  assert.deepEqual(
    evaluateRequireAdmin({
      loading: false,
      isAuthenticated: true,
      isAdmin: false,
      location: { pathname: "/admin", search: "", hash: "" },
    }),
    { action: "unauthorized" }
  );

  assert.deepEqual(
    evaluateRequireAdmin({
      loading: false,
      isAuthenticated: true,
      isAdmin: true,
      location: { pathname: "/admin", search: "", hash: "" },
    }),
    { action: "allow" }
  );
});

test("evaluateGuestRoute waits while loading, allows guests, and redirects authenticated users safely", () => {
  assert.deepEqual(
    evaluateGuestRoute({ loading: true, isAuthenticated: false, from: "/chat" }),
    { action: "loading" }
  );

  assert.deepEqual(
    evaluateGuestRoute({ loading: false, isAuthenticated: false, from: "/chat" }),
    { action: "allow" }
  );

  assert.deepEqual(
    evaluateGuestRoute({ loading: false, isAuthenticated: true, from: "/chat?q=rag" }),
    { action: "redirect", to: "/chat?q=rag" }
  );

  assert.deepEqual(
    evaluateGuestRoute({ loading: false, isAuthenticated: true, from: "//evil.com" }),
    { action: "redirect", to: "/" }
  );
});

test("sanitizeReturnTo rejects unsafe open redirects and guest-route loops", () => {
  assert.equal(sanitizeReturnTo("/chat"), "/chat");
  assert.equal(sanitizeReturnTo("/admin?view=docs#top"), "/admin?view=docs#top");
  assert.equal(sanitizeReturnTo("https://evil.com"), "/");
  assert.equal(sanitizeReturnTo("//evil.com"), "/");
  assert.equal(sanitizeReturnTo("/\\evil.com"), "/");
  assert.equal(sanitizeReturnTo("/chat\\evil"), "/");
  assert.equal(sanitizeReturnTo("/login"), "/");
  assert.equal(sanitizeReturnTo("/register?next=/chat"), "/");
  assert.equal(sanitizeReturnTo(null), "/");
});

test("successful login navigates to sanitized return-to URL", async () => {
  let target = null;
  const returnTo = sanitizeReturnTo("/admin", "/");

  await executeLoginSubmission({
    email: "admin@example.com",
    password: "password123",
    login: async () => ({ id: "a-1", role: "admin" }),
    onSuccessNavigate: () => {
      target = returnTo;
    },
    inFlightRef: { current: false },
    setIsSubmitting: () => {},
    setFieldErrors: () => {},
    setApiError: () => {},
    setSuccessMessage: () => {},
  });

  assert.equal(target, "/admin");
});

test("getVisibleNavItems hides Admin link for normal users and shows it for admins", () => {
  assert.deepEqual(
    getVisibleNavItems({ isAuthenticated: false, isAdmin: false }).map((i) => i.to),
    ["/"]
  );
  assert.deepEqual(
    getVisibleNavItems({ isAuthenticated: true, isAdmin: false }).map((i) => i.to),
    ["/", "/chat"]
  );
  assert.deepEqual(
    getVisibleNavItems({ isAuthenticated: true, isAdmin: true }).map((i) => i.to),
    ["/", "/chat", "/admin"]
  );
});

test("handleUnauthorizedSession clears state, redirects to /login with return path, and avoids /login loops", () => {
  let resetCalls = 0;
  const navigations = [];

  const redirected = handleUnauthorizedSession({
    location: { pathname: "/chat", search: "?id=2", hash: "" },
    resetAuthState: () => {
      resetCalls += 1;
    },
    navigate: (to, opts) => navigations.push({ to, opts }),
  });

  assert.equal(redirected, true);
  assert.equal(resetCalls, 1);
  assert.deepEqual(navigations, [
    {
      to: "/login",
      opts: {
        replace: true,
        state: {
          from: "/chat?id=2",
          sessionExpired: true,
        },
      },
    },
  ]);

  // Already on /login -> resets state without redirect loop
  const looped = handleUnauthorizedSession({
    location: { pathname: "/login", search: "", hash: "" },
    resetAuthState: () => {
      resetCalls += 1;
    },
    navigate: (to, opts) => navigations.push({ to, opts }),
  });

  assert.equal(looped, false);
  assert.equal(resetCalls, 2);
  assert.equal(navigations.length, 1);
});

test("public/login 401 does not clear existing session or trigger unauthorized redirect", async () => {
  const storage = createMemorySessionStorage();
  const navigations = [];
  let resetCount = 0;

  resetUnauthorizedState();
  const unsubscribe = setUnauthorizedHandler(() => {
    handleUnauthorizedSession({
      location: { pathname: "/chat", search: "", hash: "" },
      resetAuthState: () => {
        resetCount += 1;
        clearStoredToken();
      },
      navigate: (to, opts) => navigations.push({ to, opts }),
    });
  });

  try {
    await withSessionStorage(storage, async () => {
      setStoredToken("existing-session-jwt");

      // Wrong password on login -> 401 must NOT clear existing token or redirect
      await withMockFetch(
        async () => new Response(JSON.stringify({ detail: "Invalid email or password." }), { status: 401 }),
        async () => {
          await assert.rejects(
            () => loginUser({ email: "user@example.com", password: "wrong" }),
            (err) => err.status === 401
          );
        }
      );

      assert.equal(resetCount, 0);
      assert.equal(navigations.length, 0);
      assert.equal(getStoredToken(), "existing-session-jwt");

      // Authenticated request 401 -> clears token and redirects once
      await withMockFetch(
        async () => new Response(JSON.stringify({ detail: "Expired" }), { status: 401 }),
        async () => {
          await assert.rejects(
            () => requestJson("/api/chat/query", { method: "POST", body: "{}" }),
            (err) => err instanceof ApiError && err.status === 401
          );
        }
      );

      assert.equal(resetCount, 1);
      assert.equal(getStoredToken(), null);
      assert.equal(navigations.length, 1);
      assert.equal(navigations[0].to, "/login");
      assert.equal(navigations[0].opts.state.from, "/chat");
      assert.equal(navigations[0].opts.state.sessionExpired, true);
    });
  } finally {
    resetUnauthorizedState();
    unsubscribe();
  }
});
