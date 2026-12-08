import { afterEach, describe, expect, it } from "vitest";
import { getEnv, parseEnv, resetEnvCache } from "../src/config/env.js";

const BASE_VALID_ENV: Record<string, string> = {
  NODE_ENV: "test",
  PORT: "8000",
  DATABASE_URL: "postgresql://user:pass@localhost:5432/rag_test",
  PYTHON_AI_BASE_URL: "http://127.0.0.1:8001",
  INTERNAL_API_KEY: "test-internal-api-key",
  FRONTEND_ORIGIN: "http://localhost:5173",
  JWT_SECRET_KEY: "test-jwt-secret-key-at-least-32-bytes-long",
  JWT_ALGORITHM: "HS256",
  ACCESS_TOKEN_EXPIRE_MINUTES: "60",
};

describe("Environment configuration — MEMORY_RECENT_TURNS_LIMIT", () => {
  const originalLimit = process.env.MEMORY_RECENT_TURNS_LIMIT;

  afterEach(() => {
    if (originalLimit === undefined) {
      delete process.env.MEMORY_RECENT_TURNS_LIMIT;
    } else {
      process.env.MEMORY_RECENT_TURNS_LIMIT = originalLimit;
    }
    resetEnvCache();
  });

  it("defaults MEMORY_RECENT_TURNS_LIMIT to 6 when omitted", () => {
    const env = parseEnv({ ...BASE_VALID_ENV });
    expect(env.MEMORY_RECENT_TURNS_LIMIT).toBe(6);
  });

  it("accepts an explicit positive integer and exposes it via getEnv()", () => {
    const parsed = parseEnv({ ...BASE_VALID_ENV, MEMORY_RECENT_TURNS_LIMIT: "12" });
    expect(parsed.MEMORY_RECENT_TURNS_LIMIT).toBe(12);

    const saved = { ...process.env };
    try {
      Object.assign(process.env, BASE_VALID_ENV, { MEMORY_RECENT_TURNS_LIMIT: "9" });
      resetEnvCache();
      expect(getEnv().MEMORY_RECENT_TURNS_LIMIT).toBe(9);
    } finally {
      for (const key of Object.keys(process.env)) {
        if (!(key in saved)) {
          delete process.env[key];
        }
      }
      Object.assign(process.env, saved);
    }
  });

  it("rejects zero, negative, non-integer, and non-numeric values", () => {
    expect(() =>
      parseEnv({ ...BASE_VALID_ENV, MEMORY_RECENT_TURNS_LIMIT: "0" })
    ).toThrow("MEMORY_RECENT_TURNS_LIMIT");

    expect(() =>
      parseEnv({ ...BASE_VALID_ENV, MEMORY_RECENT_TURNS_LIMIT: "-3" })
    ).toThrow("MEMORY_RECENT_TURNS_LIMIT");

    expect(() =>
      parseEnv({ ...BASE_VALID_ENV, MEMORY_RECENT_TURNS_LIMIT: "2.5" })
    ).toThrow("MEMORY_RECENT_TURNS_LIMIT");

    expect(() =>
      parseEnv({ ...BASE_VALID_ENV, MEMORY_RECENT_TURNS_LIMIT: "abc" })
    ).toThrow("MEMORY_RECENT_TURNS_LIMIT");
  });
});
