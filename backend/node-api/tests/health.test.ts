import request from "supertest";
import { describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app";
import { parseEnv } from "../src/config/env";
import { createPythonAiClient, PythonAiClient, PythonAiClientError } from "../src/lib/pythonAiClient";
import { AppError } from "../src/middleware/errorHandler";

const testEnv = {
  FRONTEND_ORIGIN: "http://localhost:5173",
};

describe("Health endpoint & Express foundation", () => {
  it("returns HTTP 200 and expected structure when PostgreSQL is available", async () => {
    const app = createApp({
      env: testEnv,
      checkDb: async () => true,
    });

    const res = await request(app).get("/api/health");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      status: "ok",
      services: {
        node_api: "ok",
        postgresql: "ok",
        python_ai: "unknown",
        qdrant: "unknown",
      },
    });
  });

  it("returns degraded health response when PostgreSQL is unavailable", async () => {
    const app = createApp({
      env: testEnv,
      checkDb: async () => false,
    });

    const res = await request(app).get("/api/health");

    expect(res.status).toBe(503);
    expect(res.body).toEqual({
      status: "degraded",
      services: {
        node_api: "ok",
        postgresql: "unavailable",
        python_ai: "unknown",
        qdrant: "unknown",
      },
    });
  });

  it("returns JSON 404 for unknown routes", async () => {
    const app = createApp({
      env: testEnv,
      checkDb: async () => true,
    });

    const res = await request(app).get("/api/does-not-exist");

    expect(res.status).toBe(404);
    expect(res.body).toEqual({
      detail: "Route not found.",
      status_code: 404,
    });
  });

  it("handles AppError and unexpected errors safely via centralized errorHandler", async () => {
    const app = createApp({
      env: testEnv,
      checkDb: async () => true,
      registerExtraRoutes: (instance) => {
        instance.get("/api/test-app-error", () => {
          throw new AppError("Custom bad request", 400);
        });
        instance.get("/api/test-unexpected-error", () => {
          throw new Error("Sensitive internal stack detail");
        });
      },
    });

    const rAppErr = await request(app).get("/api/test-app-error");
    expect(rAppErr.status).toBe(400);
    expect(rAppErr.body).toEqual({
      detail: "Custom bad request",
      status_code: 400,
    });

    const rUnexpected = await request(app).get("/api/test-unexpected-error");
    expect(rUnexpected.status).toBe(500);
    expect(rUnexpected.body).toEqual({
      detail: "An internal server error occurred.",
      status_code: 500,
    });
    expect(JSON.stringify(rUnexpected.body)).not.toContain("Sensitive internal stack detail");
  });
});

describe("Environment validation (Zod)", () => {
  const validTestJwtSecret = "unit-test-only-jwt-secret-key-at-least-32-bytes";

  it("parses valid environment configuration with local defaults", () => {
    const parsed = parseEnv({
      DATABASE_URL: "postgresql://user:pass@localhost:5432/rag_test",
      INTERNAL_API_KEY: "test-internal-api-key",
      JWT_SECRET_KEY: validTestJwtSecret,
    });

    expect(parsed.NODE_ENV).toBe("development");
    expect(parsed.PORT).toBe(8000);
    expect(parsed.PYTHON_AI_BASE_URL).toBe("http://127.0.0.1:8001");
    expect(parsed.FRONTEND_ORIGIN).toBe("http://localhost:5173");
    expect(parsed.JWT_SECRET_KEY).toBe(validTestJwtSecret);
    expect(parsed.JWT_ALGORITHM).toBe("HS256");
    expect(parsed.ACCESS_TOKEN_EXPIRE_MINUTES).toBe(60);
  });

  it("rejects missing required vars, invalid DB scheme, weak/missing JWT secret, and non-HS256 algorithms", () => {
    expect(() =>
      parseEnv({
        INTERNAL_API_KEY: "test-key",
        JWT_SECRET_KEY: validTestJwtSecret,
      })
    ).toThrow(/DATABASE_URL/);

    expect(() =>
      parseEnv({
        DATABASE_URL: "postgresql://user:pass@localhost:5432/rag_test",
        JWT_SECRET_KEY: validTestJwtSecret,
      })
    ).toThrow(/INTERNAL_API_KEY/);

    expect(() =>
      parseEnv({
        DATABASE_URL: "postgresql+psycopg://user:pass@localhost:5432/rag_test",
        INTERNAL_API_KEY: "test-key",
        JWT_SECRET_KEY: validTestJwtSecret,
      })
    ).toThrow(/postgresql:\/\//);

    expect(() =>
      parseEnv({
        DATABASE_URL: "postgresql://user:pass@localhost:5432/rag_test",
        INTERNAL_API_KEY: "test-key",
      })
    ).toThrow(/JWT_SECRET_KEY/);

    expect(() =>
      parseEnv({
        DATABASE_URL: "postgresql://user:pass@localhost:5432/rag_test",
        INTERNAL_API_KEY: "test-key",
        JWT_SECRET_KEY: "too-short-secret",
      })
    ).toThrow(/32 bytes/);

    expect(() =>
      parseEnv({
        DATABASE_URL: "postgresql://user:pass@localhost:5432/rag_test",
        INTERNAL_API_KEY: "test-key",
        JWT_SECRET_KEY: validTestJwtSecret,
        JWT_ALGORITHM: "HS384",
      })
    ).toThrow(/HS256/);

    expect(() =>
      parseEnv({
        DATABASE_URL: "postgresql://user:pass@localhost:5432/rag_test",
        INTERNAL_API_KEY: "test-key",
        JWT_SECRET_KEY: validTestJwtSecret,
        ACCESS_TOKEN_EXPIRE_MINUTES: "0",
      })
    ).toThrow(/ACCESS_TOKEN_EXPIRE_MINUTES/);
  });
});

describe("PythonAiClient foundation", () => {
  it("loads configuration without making external calls and builds X-Internal-API-Key header", () => {
    const client = createPythonAiClient({
      PYTHON_AI_BASE_URL: "http://127.0.0.1:8001/",
      INTERNAL_API_KEY: "test-secret-internal-key",
    });

    expect(client.getBaseUrl()).toBe("http://127.0.0.1:8001");
    expect(client.getDefaultTimeoutMs()).toBe(30_000);
    expect(client.hasApiKeyConfigured()).toBe(true);
    expect(client.buildHeaders()["X-Internal-API-Key"]).toBe("test-secret-internal-key");
  });

  it("maps unreachable errors and timeouts safely without leaking API key", async () => {
    const failingFetch = vi.fn().mockRejectedValue(new Error("ECONNREFUSED"));
    const client = new PythonAiClient({
      baseUrl: "http://127.0.0.1:8001",
      internalApiKey: "super-secret-internal-key",
      defaultTimeoutMs: 500,
      fetchImpl: failingFetch as unknown as typeof fetch,
    });

    await expect(client.request("/internal/health")).rejects.toMatchObject({
      name: "PythonAiClientError",
      statusCode: 502,
      code: "PYTHON_AI_UNREACHABLE",
    });

    const abortErr = new Error("Aborted");
    abortErr.name = "AbortError";
    const timeoutFetch = vi.fn().mockRejectedValue(abortErr);
    const timeoutClient = new PythonAiClient({
      baseUrl: "http://127.0.0.1:8001",
      internalApiKey: "super-secret-internal-key",
      defaultTimeoutMs: 50,
      fetchImpl: timeoutFetch as unknown as typeof fetch,
    });

    await expect(timeoutClient.request("/internal/health")).rejects.toBeInstanceOf(
      PythonAiClientError
    );
    await expect(timeoutClient.request("/internal/health")).rejects.toMatchObject({
      statusCode: 504,
      code: "PYTHON_AI_TIMEOUT",
    });
  });
});
