import { AuthApiError } from "../api/auth.js";
import { resetUnauthorizedState } from "../api/client.js";
import { buildLocationPath, sanitizeReturnTo } from "../utils/routeHelpers.js";

export function deriveAuthFlags(user, token) {
  return {
    isAuthenticated: Boolean(user && token),
    isAdmin: Boolean(user && user.role === "admin"),
  };
}

export async function hydrateAuthSession({
  readToken,
  clearToken,
  fetchCurrentUser,
  onAuthenticated,
  onUnauthenticated,
  onComplete,
  isCurrentSession = () => true,
}) {
  const storedToken = readToken();

  if (!storedToken) {
    if (isCurrentSession()) {
      onUnauthenticated();
    }
    onComplete?.();
    return { authenticated: false, user: null, token: null };
  }

  try {
    const currentUser = await fetchCurrentUser({ token: storedToken });
    if (!isCurrentSession()) {
      return { authenticated: false, user: null, token: null, stale: true };
    }
    onAuthenticated(currentUser, storedToken);
    return { authenticated: true, user: currentUser, token: storedToken };
  } catch {
    if (!isCurrentSession()) {
      return { authenticated: false, user: null, token: null, stale: true };
    }
    clearToken();
    onUnauthenticated();
    return { authenticated: false, user: null, token: null };
  } finally {
    onComplete?.();
  }
}

export async function performLogin({
  email,
  password,
  authenticate,
  saveToken,
  fetchCurrentUser,
  onAuthenticated,
  onReset,
  onSessionStarted = resetUnauthorizedState,
  isCurrentSession = () => true,
}) {
  const tokenPayload = await authenticate({ email, password });
  const accessToken = tokenPayload.access_token;

  if (!isCurrentSession()) {
    throw new AuthApiError("Login was superseded by a newer session change.", {
      status: 0,
    });
  }

  const persisted = saveToken(accessToken);
  if (!persisted) {
    onReset();
    throw new AuthApiError(
      "Unable to persist authentication session in browser storage. Please enable session storage and try again.",
      { status: 0 }
    );
  }
  onSessionStarted?.();

  try {
    const currentUser = await fetchCurrentUser({ token: accessToken });
    if (!isCurrentSession()) {
      throw new AuthApiError("Login was superseded by a newer session change.", {
        status: 0,
      });
    }
    onAuthenticated(currentUser, accessToken);
    return currentUser;
  } catch (err) {
    if (isCurrentSession()) {
      onReset();
    }
    throw err;
  }
}

export function handleUnauthorizedSession({ location, resetAuthState, navigate }) {
  resetAuthState();

  const currentPathname = location?.pathname || "/";
  if (currentPathname === "/login") {
    return false;
  }

  const from = sanitizeReturnTo(buildLocationPath(location), "/");
  navigate("/login", {
    replace: true,
    state: {
      from,
      sessionExpired: true,
    },
  });
  return true;
}
