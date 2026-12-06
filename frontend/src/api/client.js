export const API_BASE_URL = (
  import.meta.env?.VITE_API_BASE_URL || "http://127.0.0.1:8000"
).replace(/\/+$/, "");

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

export async function requestJson(
  path,
  {
    method = "GET",
    headers = {},
    body,
    signal,
    formatError,
  } = {}
) {
  let response;
  try {
    response = await fetch(`${API_BASE_URL}${path}`, {
      method,
      headers,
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
