import { ApiError, requestJson } from "./client.js";

/**
 * Fetch aggregated system health from Node.js GET /api/health.
 */
export async function fetchSystemHealth({ signal } = {}) {
  const payload = await requestJson("/api/health", {
    method: "GET",
    signal,
    skipAuth: true,
  });

  if (
    !payload ||
    typeof payload.status !== "string" ||
    !payload.services ||
    typeof payload.services !== "object"
  ) {
    throw new ApiError("Received an invalid health response format from the server.", {
      status: 500,
    });
  }

  return payload;
}
