import { clearStoredToken, getStoredToken } from "../utils/tokenStorage.js";

export const API_BASE_URL = (
  import.meta.env?.VITE_API_BASE_URL || "http://127.0.0.1:8000"
).replace(/\/+$/, "");

let unauthorizedHandler = null;
let isHandlingUnauthorized = false;
let lastInvalidatedToken = null;

export function resetUnauthorizedState() {
  lastInvalidatedToken = null;
}

export function setUnauthorizedHandler(handler) {
  unauthorizedHandler = typeof handler === "function" ? handler : null;
  return () => {
    if (unauthorizedHandler === handler) {
      unauthorizedHandler = null;
    }
  };
}

export class ApiError extends Error {
  constructor(message, { status = 0, detail = null } = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.detail = detail;
  }
}

export function extractErrorDetail(payload) {
  if (!payload || typeof payload !== "object") {
    return null;
  }
  const { detail } = payload;
  if (typeof detail === "string" && detail.trim()) {
    return detail.trim();
  }
  if (Array.isArray(detail) && detail.length > 0) {
    const first = detail[0];
    if (first && typeof first.msg === "string" && first.msg.trim()) {
      return first.msg.trim();
    }
  }
  return null;
}

function findAuthorizationKey(headers) {
  return Object.keys(headers).find((key) => key.toLowerCase() === "authorization") || null;
}

function extractBearerToken(value) {
  if (typeof value !== "string") {
    return null;
  }
  const match = value.trim().match(/^Bearer\s+(\S+)$/i);
  return match ? match[1] : null;
}

export async function requestJson(
  path,
  {
    method = "GET",
    headers = {},
    body,
    signal,
    formatError,
    skipAuth = false,
  } = {}
) {
  const requestHeaders = { ...headers };
  const explicitAuthKey = findAuthorizationKey(requestHeaders);
  const hasExplicitAuth = explicitAuthKey !== null;

  if (!skipAuth && !hasExplicitAuth) {
    const token = getStoredToken();
    if (token) {
      requestHeaders.Authorization = `Bearer ${token}`;
      if (lastInvalidatedToken && lastInvalidatedToken !== token) {
        lastInvalidatedToken = null;
      }
    }
  }

  const effectiveAuthValue = hasExplicitAuth
    ? requestHeaders[explicitAuthKey]
    : requestHeaders.Authorization;
  const sentBearerToken = !skipAuth ? extractBearerToken(effectiveAuthValue) : null;

  let response;
  try {
    response = await fetch(`${API_BASE_URL}${path}`, {
      method,
      headers: requestHeaders,
      body,
      signal,
    });
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw err;
    }
    throw new ApiError(
      "Unable to reach the backend server. Please verify the API is running and try again.",
      { status: 0, detail: err instanceof Error ? err.message : null }
    );
  }

  const payload = await response.json().catch(() => null);

  if (!response.ok) {
    const detail = extractErrorDetail(payload);

    if (response.status === 401 && sentBearerToken) {
      const currentStoredToken = getStoredToken();
      const shouldInvalidateStored = !hasExplicitAuth
        ? currentStoredToken === sentBearerToken
        : currentStoredToken === sentBearerToken ||
          (currentStoredToken === null && lastInvalidatedToken !== sentBearerToken);

      if (shouldInvalidateStored) {
        lastInvalidatedToken = sentBearerToken;
        clearStoredToken();
        if (unauthorizedHandler && !isHandlingUnauthorized) {
          isHandlingUnauthorized = true;
          try {
            await unauthorizedHandler({ status: 401, detail, path });
          } finally {
            isHandlingUnauthorized = false;
          }
        }
      }
    }

    const message = formatError
      ? formatError(response.status, detail)
      : detail || `Request failed with HTTP ${response.status}.`;
    throw new ApiError(message, {
      status: response.status,
      detail,
    });
  }

  return payload;
}
