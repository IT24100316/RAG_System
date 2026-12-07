const GUEST_ONLY_PATHS = new Set(["/login", "/register"]);

/**
 * Validate and normalize an internal return-to path to prevent open redirects
 * and login/register redirect loops.
 */
export function sanitizeReturnTo(target, fallback = "/") {
  if (typeof target !== "string") {
    return fallback;
  }

  const trimmed = target.trim();
  if (!trimmed || !trimmed.startsWith("/")) {
    return fallback;
  }

  // Reject protocol-relative URLs (//evil.com), backslashes, or control characters.
  if (
    trimmed.startsWith("//") ||
    trimmed.startsWith("/\\") ||
    trimmed.includes("\\") ||
    /[\u0000-\u001F\u007F]/.test(trimmed)
  ) {
    return fallback;
  }

  const pathname = trimmed.split(/[?#]/)[0];
  if (GUEST_ONLY_PATHS.has(pathname)) {
    return fallback;
  }

  return trimmed;
}

export function buildLocationPath(location) {
  if (!location || typeof location.pathname !== "string") {
    return "/";
  }
  const search = typeof location.search === "string" ? location.search : "";
  const hash = typeof location.hash === "string" ? location.hash : "";
  return `${location.pathname}${search}${hash}`;
}

export function evaluateProtectedRoute({ loading, isAuthenticated, location }) {
  if (loading) {
    return { action: "loading" };
  }
  if (!isAuthenticated) {
    return {
      action: "redirect",
      to: "/login",
      state: { from: sanitizeReturnTo(buildLocationPath(location), "/") },
    };
  }
  return { action: "allow" };
}

export function evaluateRequireAdmin({ loading, isAuthenticated, isAdmin, location }) {
  if (loading) {
    return { action: "loading" };
  }
  if (!isAuthenticated) {
    return {
      action: "redirect",
      to: "/login",
      state: { from: sanitizeReturnTo(buildLocationPath(location), "/") },
    };
  }
  if (!isAdmin) {
    return { action: "unauthorized" };
  }
  return { action: "allow" };
}

export function evaluateGuestRoute({ loading, isAuthenticated, from }) {
  if (loading) {
    return { action: "loading" };
  }
  if (isAuthenticated) {
    return {
      action: "redirect",
      to: sanitizeReturnTo(from, "/"),
    };
  }
  return { action: "allow" };
}

export function getVisibleNavItems({ isAuthenticated, isAdmin }) {
  const items = [{ to: "/", label: "Home" }];
  if (isAuthenticated) {
    items.push({ to: "/chat", label: "User Chat" });
  }
  if (isAuthenticated && isAdmin) {
    items.push({ to: "/admin", label: "Admin Dashboard" });
  }
  return items;
}
