import { ApiError, requestJson } from "./client.js";

export class AuthApiError extends ApiError {
  constructor(message, options = {}) {
    super(message, options);
    this.name = "AuthApiError";
  }
}

function formatAuthError(status, detail) {
  if (status === 400 || status === 422) {
    return detail || "Please check your credentials and try again.";
  }
  if (status === 401) {
    return detail || "Invalid email or password.";
  }
  if (status === 403) {
    return detail || "Your account does not have permission to access this resource.";
  }
  if (status === 409) {
    return detail || "An account with this email already exists.";
  }
  if (status >= 500) {
    return detail || "An unexpected authentication server error occurred.";
  }
  return detail || `Authentication request failed with HTTP ${status}.`;
}

function normalizeEmail(email) {
  return typeof email === "string" ? email.trim().toLowerCase() : "";
}

function normalizeFullName(fullName) {
  if (typeof fullName !== "string") {
    return null;
  }
  const trimmed = fullName.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Register a new user via POST /api/auth/register.
 */
export async function registerUser({ email, password, full_name, fullName } = {}, { signal } = {}) {
  const cleanEmail = normalizeEmail(email);
  if (!cleanEmail) {
    throw new AuthApiError("Email is required.", { status: 400 });
  }
  if (typeof password !== "string" || !password) {
    throw new AuthApiError("Password is required.", { status: 400 });
  }

  const normalizedName = normalizeFullName(full_name !== undefined ? full_name : fullName);
  const body = {
    email: cleanEmail,
    password,
    ...(normalizedName !== null ? { full_name: normalizedName } : {}),
  };

  let payload;
  try {
    payload = await requestJson("/api/auth/register", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal,
      skipAuth: true,
      formatError: formatAuthError,
    });
  } catch (err) {
    if (err instanceof ApiError) {
      throw new AuthApiError(err.message, { status: err.status, detail: err.detail });
    }
    throw err;
  }

  if (!payload || typeof payload.id !== "string" || typeof payload.email !== "string") {
    throw new AuthApiError("Received an invalid registration response from the server.", {
      status: 500,
    });
  }

  return payload;
}

/**
 * Authenticate a user via POST /api/auth/login and return the token payload.
 */
export async function loginUser({ email, password } = {}, { signal } = {}) {
  const cleanEmail = normalizeEmail(email);
  if (!cleanEmail) {
    throw new AuthApiError("Email is required.", { status: 400 });
  }
  if (typeof password !== "string" || !password) {
    throw new AuthApiError("Password is required.", { status: 400 });
  }

  let payload;
  try {
    payload = await requestJson("/api/auth/login", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        email: cleanEmail,
        password,
      }),
      signal,
      skipAuth: true,
      formatError: formatAuthError,
    });
  } catch (err) {
    if (err instanceof ApiError) {
      throw new AuthApiError(err.message, { status: err.status, detail: err.detail });
    }
    throw err;
  }

  if (!payload || typeof payload.access_token !== "string" || !payload.access_token.trim()) {
    throw new AuthApiError("Received an invalid login response from the server.", {
      status: 500,
    });
  }

  return payload;
}

/**
 * Fetch the currently authenticated user via GET /api/auth/me.
 */
export async function getCurrentUser({ token, signal } = {}) {
  const headers = {};
  if (typeof token === "string" && token.trim()) {
    headers.Authorization = `Bearer ${token.trim()}`;
  }

  let payload;
  try {
    payload = await requestJson("/api/auth/me", {
      method: "GET",
      headers,
      signal,
      formatError: formatAuthError,
    });
  } catch (err) {
    if (err instanceof ApiError) {
      throw new AuthApiError(err.message, { status: err.status, detail: err.detail });
    }
    throw err;
  }

  if (
    !payload ||
    typeof payload.id !== "string" ||
    typeof payload.email !== "string" ||
    typeof payload.role !== "string"
  ) {
    throw new AuthApiError("Received an invalid user profile response from the server.", {
      status: 500,
    });
  }

  return payload;
}
