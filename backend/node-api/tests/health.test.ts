import request from "supertest";
import { describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app";
import { parseEnv } from "../src/config/env";
import { createPythonAiClient, PythonAiClient, PythonAiClientError } from "../src/lib/pythonAiClient";
import { AppError } from "../src/middleware/errorHandler";
import {
  createPythonHealthChecker,
  DEFAULT_HEALTH_CHECK_TIMEOUT_MS,
} from "../src/modules/health/health.service";

const testEnv = {
  NODE_ENV: "test" as const,
  FRONTEND_ORIGIN: "http://localhost:5173",
};

const TEST_INTERNAL_KEY = "unit-test-only-health-internal-key-never-expose-999";

function makeHealthyPythonPayload(overrides: Record<string, unknown> = {}) {
  return {
    status: "ok",
    app_name: "Advanced Agentic RAG System",
    environment: "development",
    version: "0.1.0",
    services: {
      backend: {
        status: "connected",
        detail: "FastAPI backend is running.",
      },
      postgresql: {
        status: "connected",
        detail: "PostgreSQL connection succeeded.",
      },
      qdrant: {
        status: "connected",
        detail: "Qdrant is reachable (1 existing collections).",
        collection_config: {
          collection_name: "document_chunks",
          vector_size: 768,
          distance_metric: "Cosine",
        },
      },
    },
    ...overrides,
  };
}

function makePythonClientWithFetch(fetchImpl: typeof fetch) {
  return new PythonAiClient({
    baseUrl: "http://127.0.0.1:8001",
    internalApiKey: TEST_INTERNAL_KEY,
    fetchImpl,
  });
}

describe("Health endpoint & Express foundation", () => {
  it("returns HTTP 200 and Home.jsx-compatible nested structure when all services are connected", async () => {
    const mockFetch = vi.fn(async () => {
      return new Response(JSON.stringify(makeHealthyPythonPayload()), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const app = createApp({
      env: testEnv,
      checkDb: async () => true,
      pythonAiClient: makePythonClientWithFetch(mockFetch as unknown as typeof fetch),
    });

    const res = await request(app).get("/api/health");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      status: "ok",
      app_name: "Advanced Agentic RAG System",
      environment: "test",
      version: "0.1.0",
      services: {
        backend: {
          status: "connected",
          detail: "Node.js API is running.",
        },
        postgresql: {
          status: "connected",
          detail: "PostgreSQL connection succeeded.",
        },
        python_ai: {
          status: "connected",
          detail: "FastAPI backend is running.",
        },
        qdrant: {
          status: "connected",
          detail: "Qdrant is reachable (1 existing collections).",
          collection_config: {
            collection_name: "document_chunks",
            vector_size: 768,
            distance_metric: "Cosine",
          },
        },
      },
    });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:8001/internal/health");
    expect(init.method).toBe("GET");
    expect((init.headers as Record<string, string>)["X-Internal-API-Key"]).toBe(
      TEST_INTERNAL_KEY
    );
  });

  it("returns HTTP 200 with status=degraded when Node PostgreSQL check fails even if Python reports healthy", async () => {
    const mockFetch = vi.fn(async () => {
      return new Response(JSON.stringify(makeHealthyPythonPayload()), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const app = createApp({
      env: testEnv,
      checkDb: async () => false,
      pythonAiClient: makePythonClientWithFetch(mockFetch as unknown as typeof fetch),
    });

    const res = await request(app).get("/api/health");

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("degraded");
    expect(res.body.services.backend.status).toBe("connected");
    expect(res.body.services.postgresql).toEqual({
      status: "unavailable",
      detail: "PostgreSQL is unreachable.",
    });
    expect(res.body.services.python_ai.status).toBe("connected");
    expect(res.body.services.qdrant.status).toBe("connected");
  });

  it("returns HTTP 200 with status=degraded when Python is unavailable or times out without crashing", async () => {
    const abortErr = new Error("Aborted");
    abortErr.name = "AbortError";

    const mockFetch = vi
      .fn()
      .mockRejectedValueOnce(new Error("connect ECONNREFUSED 127.0.0.1:8001"))
      .mockRejectedValueOnce(abortErr);

    const app = createApp({
      env: testEnv,
      checkDb: async () => true,
      pythonAiClient: makePythonClientWithFetch(mockFetch as unknown as typeof fetch),
    });

    const rUnreachable = await request(app).get("/api/health");
    expect(rUnreachable.status).toBe(200);
    expect(rUnreachable.body.status).toBe("degraded");
    expect(rUnreachable.body.services.backend.status).toBe("connected");
    expect(rUnreachable.body.services.postgresql.status).toBe("connected");
    expect(rUnreachable.body.services.python_ai.status).toBe("unavailable");
    expect(rUnreachable.body.services.qdrant.status).toBe("unavailable");
    expect(rUnreachable.body.services.python_ai.detail).toMatch(/unreachable/i);

    const rTimeout = await request(app).get("/api/health");
    expect(rTimeout.status).toBe(200);
    expect(rTimeout.body.status).toBe("degraded");
    expect(rTimeout.body.services.python_ai.status).toBe("unavailable");
    expect(rTimeout.body.services.qdrant.status).toBe("unavailable");
    expect(rTimeout.body.services.python_ai.detail).toMatch(/timed out/i);
  });

  it("returns HTTP 200 with status=degraded safely on Python 5xx, Qdrant unavailable, or malformed Python payload without leaking secrets", async () => {
    const qdrantDownPayload = makeHealthyPythonPayload();
    qdrantDownPayload.services.qdrant = {
      status: "unavailable",
      detail: "Qdrant is unreachable.",
      collection_config: {
        collection_name: "document_chunks",
        vector_size: 768,
        distance_metric: "Cosine",
      },
    };

    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            detail: `Internal crash secret=${TEST_INTERNAL_KEY} postgres://user:pw@host/db`,
          }),
          { status: 500, headers: { "Content-Type": "application/json" } }
        )
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(qdrantDownPayload), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ unexpected: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      );

    const app = createApp({
      env: testEnv,
      checkDb: async () => true,
      pythonAiClient: makePythonClientWithFetch(mockFetch as unknown as typeof fetch),
    });

    const r500 = await request(app).get("/api/health");
    expect(r500.status).toBe(200);
    expect(r500.body.status).toBe("degraded");
    expect(r500.body.services.python_ai.status).toBe("unavailable");
    expect(r500.body.services.qdrant.status).toBe("unavailable");
    expect(JSON.stringify(r500.body)).not.toContain(TEST_INTERNAL_KEY);
    expect(JSON.stringify(r500.body)).not.toContain("postgres://");

    const rQdrantDown = await request(app).get("/api/health");
    expect(rQdrantDown.status).toBe(200);
    expect(rQdrantDown.body.status).toBe("degraded");
    expect(rQdrantDown.body.services.python_ai.status).toBe("connected");
    expect(rQdrantDown.body.services.qdrant.status).toBe("unavailable");

    const rMalformed = await request(app).get("/api/health");
    expect(rMalformed.status).toBe(200);
    expect(rMalformed.body.status).toBe("degraded");
    expect(rMalformed.body.services.python_ai.status).toBe("unavailable");
    expect(rMalformed.body.services.qdrant.status).toBe("unavailable");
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

  it("uses 8000 ms as DEFAULT_HEALTH_CHECK_TIMEOUT_MS and passes it to /internal/health", async () => {
    expect(DEFAULT_HEALTH_CHECK_TIMEOUT_MS).toBe(8_000);

    const requestSpy = vi.fn().mockResolvedValue(makeHealthyPythonPayload());
    const checker = createPythonHealthChecker({
      pythonAiClient: { request: requestSpy } as unknown as PythonAiClient,
    });

    const result = await checker();
    expect(result.pythonAi.status).toBe("connected");
    expect(result.qdrant.status).toBe("connected");
    expect(requestSpy).toHaveBeenCalledWith("/internal/health", {
      method: "GET",
      timeoutMs: 8_000,
    });
  });

  it("reports pythonAi and qdrant unavailable when Python health request genuinely times out", async () => {
    const requestSpy = vi
      .fn()
      .mockRejectedValue(
        new PythonAiClientError("Python AI request timed out.", 504, "PYTHON_AI_TIMEOUT")
      );
    const checker = createPythonHealthChecker({
      pythonAiClient: { request: requestSpy } as unknown as PythonAiClient,
    });

    const result = await checker();
    expect(result.pythonAi).toEqual({
      status: "unavailable",
      detail: "Python AI service timed out.",
    });
    expect(result.qdrant).toEqual({
      status: "unavailable",
      detail: "Qdrant status unavailable (Python AI service timed out).",
      collection_config: null,
    });
  });
});
