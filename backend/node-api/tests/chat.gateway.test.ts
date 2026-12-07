import crypto from "crypto";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app";
import { PythonAiClient } from "../src/lib/pythonAiClient";
import { signAccessToken, type JwtConfig } from "../src/modules/auth/jwt.service";
import { hashPassword } from "../src/modules/auth/password.service";
import {
  DuplicateEmailError,
  normalizeEmail,
  USER_ROLES,
  type CreateUserInput,
  type UserRecord,
  type UserRepository,
} from "../src/modules/auth/user.repository";

const TEST_JWT_CONFIG: JwtConfig = {
  JWT_SECRET_KEY: "unit-test-only-chat-gateway-jwt-secret-key-32b!!",
  JWT_ALGORITHM: "HS256",
  ACCESS_TOKEN_EXPIRE_MINUTES: 60,
};

const TEST_INTERNAL_API_KEY = "unit-test-only-chat-internal-key-never-leak-8888";

class InMemoryUserRepository implements UserRepository {
  private readonly users = new Map<string, UserRecord>();

  async findByEmail(email: string): Promise<UserRecord | null> {
    const normalized = normalizeEmail(email);
    for (const user of this.users.values()) {
      if (user.email === normalized) {
        return user;
      }
    }
    return null;
  }

  async findById(id: string): Promise<UserRecord | null> {
    return this.users.get(id) ?? null;
  }

  async createUser(data: CreateUserInput): Promise<UserRecord> {
    const normalized = normalizeEmail(data.email);
    if (await this.findByEmail(normalized)) {
      throw new DuplicateEmailError();
    }
    const now = new Date();
    const record: UserRecord = {
      id: crypto.randomUUID(),
      email: normalized,
      passwordHash: data.passwordHash,
      fullName: data.fullName ?? null,
      role: data.role,
      isActive: data.isActive,
      createdAt: now,
      updatedAt: now,
    };
    this.users.set(record.id, record);
    return record;
  }
}

async function setupGatewayApp(fetchImpl: typeof fetch) {
  const userRepo = new InMemoryUserRepository();

  const normalUser = await userRepo.createUser({
    email: "student@example.com",
    passwordHash: await hashPassword("StudentPass#2026!"),
    fullName: "Normal Student",
    role: USER_ROLES.USER,
    isActive: true,
  });
  const inactiveUser = await userRepo.createUser({
    email: "inactive@example.com",
    passwordHash: await hashPassword("InactivePass#2026!"),
    fullName: "Inactive User",
    role: USER_ROLES.USER,
    isActive: false,
  });

  const pythonAiClient = new PythonAiClient({
    baseUrl: "http://127.0.0.1:8001",
    internalApiKey: TEST_INTERNAL_API_KEY,
    fetchImpl,
  });

  const app = createApp({
    env: {
      FRONTEND_ORIGIN: "http://localhost:5173",
      ...TEST_JWT_CONFIG,
    },
    checkDb: async () => true,
    userRepository: userRepo,
    pythonAiClient,
  });

  return {
    app,
    normalUser,
    normalToken: signAccessToken(normalUser.id, { config: TEST_JWT_CONFIG }),
    inactiveToken: signAccessToken(inactiveUser.id, { config: TEST_JWT_CONFIG }),
  };
}

// ---------------------------------------------------------------------------
// Authentication tests
// ---------------------------------------------------------------------------

describe("Chat & Agent gateway authentication", () => {
  it("rejects missing, invalid, and inactive-user tokens on both endpoints before calling Python", async () => {
    const mockFetch = vi.fn();
    const { app, inactiveToken } = await setupGatewayApp(
      mockFetch as unknown as typeof fetch
    );

    for (const path of ["/api/chat/query", "/api/agent/query"]) {
      const rMissing = await request(app).post(path).send({ question: "What is PCA?" });
      expect(rMissing.status).toBe(401);
      expect(rMissing.headers["www-authenticate"]).toBe("Bearer");

      const rInvalid = await request(app)
        .post(path)
        .set("Authorization", "Bearer invalid.jwt.token")
        .send({ question: "What is PCA?" });
      expect(rInvalid.status).toBe(401);
      expect(rInvalid.headers["www-authenticate"]).toBe("Bearer");

      const rInactive = await request(app)
        .post(path)
        .set("Authorization", `Bearer ${inactiveToken}`)
        .send({ question: "What is PCA?" });
      expect(rInactive.status).toBe(403);
    }

    expect(mockFetch).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Basic RAG gateway (POST /api/chat/query)
// ---------------------------------------------------------------------------

describe("POST /api/chat/query (Basic RAG gateway)", () => {
  it("allows normal authenticated users, injects X-Internal-API-Key, strips extra body fields, and forwards exact ChatQueryResponse", async () => {
    const docId = crypto.randomUUID();
    const pythonPayload = {
      question: "What did XCON save?",
      answer: "XCON saved $25 million for DEC [lecture_3.pdf, Page 19].",
      citations: [
        {
          document_id: docId,
          filename: "lecture_3.pdf",
          page_number: 19,
          chunk_index: 2,
          score: 0.9123,
          snippet: "XCON saved $25 million for DEC.",
        },
      ],
      used_fallback: false,
      retrieved_chunks_count: 1,
    };

    const mockFetch = vi.fn(async () => {
      return new Response(JSON.stringify(pythonPayload), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const { app, normalToken } = await setupGatewayApp(
      mockFetch as unknown as typeof fetch
    );

    const res = await request(app)
      .post("/api/chat/query")
      .set("Authorization", `Bearer ${normalToken}`)
      .send({
        question: "  What did XCON save?  ",
        user_id: crypto.randomUUID(),
        role: "admin",
      });

    expect(res.status).toBe(200);
    expect(res.body).toEqual(pythonPayload);

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:8001/internal/chat/query");
    expect(init.method).toBe("POST");
    const headers = init.headers as Record<string, string>;
    expect(headers["X-Internal-API-Key"]).toBe(TEST_INTERNAL_API_KEY);
    // Extra identity/role fields must never be forwarded
    expect(init.body).toBe(JSON.stringify({ question: "What did XCON save?" }));
  });

  it("rejects missing, empty, whitespace-only, non-string, and >2000 char questions with 422 before calling Python", async () => {
    const mockFetch = vi.fn();
    const { app, normalToken } = await setupGatewayApp(
      mockFetch as unknown as typeof fetch
    );

    const invalidBodies = [
      {},
      { question: "" },
      { question: "   \t\n  " },
      { question: 12345 },
      { question: null },
      { question: "a".repeat(2001) },
    ];

    for (const body of invalidBodies) {
      const res = await request(app)
        .post("/api/chat/query")
        .set("Authorization", `Bearer ${normalToken}`)
        .send(body);
      expect(res.status).toBe(422);
      expect(res.body.status_code).toBe(422);
    }

    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("maps Python 4xx, 5xx (with secret redaction), timeout (504), and connection failure (502) safely", async () => {
    const abortErr = new Error("Aborted");
    abortErr.name = "AbortError";

    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ detail: "Question cannot be empty.", status_code: 422 }),
          { status: 422, headers: { "Content-Type": "application/json" } }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            detail: `Qdrant unavailable key=${TEST_INTERNAL_API_KEY}`,
            status_code: 503,
          }),
          { status: 503, headers: { "Content-Type": "application/json" } }
        )
      )
      .mockRejectedValueOnce(abortErr)
      .mockRejectedValueOnce(new Error("connect ECONNREFUSED 127.0.0.1:8001"));

    const consoleErrSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      const { app, normalToken } = await setupGatewayApp(
        mockFetch as unknown as typeof fetch
      );

      const r422 = await request(app)
        .post("/api/chat/query")
        .set("Authorization", `Bearer ${normalToken}`)
        .send({ question: "Valid question?" });
      expect(r422.status).toBe(422);

      const r5xx = await request(app)
        .post("/api/chat/query")
        .set("Authorization", `Bearer ${normalToken}`)
        .send({ question: "Valid question?" });
      expect(r5xx.status).toBe(502);
      expect(JSON.stringify(r5xx.body)).not.toContain(TEST_INTERNAL_API_KEY);
      expect(r5xx.body.detail).toContain("[REDACTED]");

      const rTimeout = await request(app)
        .post("/api/chat/query")
        .set("Authorization", `Bearer ${normalToken}`)
        .send({ question: "Valid question?" });
      expect(rTimeout.status).toBe(504);

      const rConn = await request(app)
        .post("/api/chat/query")
        .set("Authorization", `Bearer ${normalToken}`)
        .send({ question: "Valid question?" });
      expect(rConn.status).toBe(502);

      const allLogged = [
        ...consoleErrSpy.mock.calls.flat(),
        ...consoleLogSpy.mock.calls.flat(),
      ].join(" ");
      expect(allLogged).not.toContain(TEST_INTERNAL_API_KEY);
    } finally {
      consoleErrSpy.mockRestore();
      consoleLogSpy.mockRestore();
    }
  });
});

// ---------------------------------------------------------------------------
// Agentic RAG gateway (POST /api/agent/query)
// ---------------------------------------------------------------------------

describe("POST /api/agent/query (Agentic RAG gateway)", () => {
  it("forwards answered, clarification, abstention, and retry AgentQueryResponse payloads verbatim", async () => {
    const docId = crypto.randomUUID();
    const answeredPayload = {
      status: "answered",
      original_question: "What did XCON save?",
      final_query: "What did XCON save for DEC?",
      answer: "XCON saved $25 million for DEC [lecture_3.pdf, Page 19].",
      citations: [
        {
          document_id: docId,
          filename: "lecture_3.pdf",
          page_number: 19,
          chunk_index: 2,
          score: 0.9123,
          snippet: "XCON saved $25 million for DEC.",
        },
      ],
      clarification_question: null,
      reason: "Grounded and complete.",
      used_fallback: false,
      retrieved_chunks_count: 1,
      attempts_used: 1,
    };
    const clarificationPayload = {
      status: "clarification_needed",
      original_question: "explain?",
      final_query: null,
      answer: "",
      citations: [],
      clarification_question: "Which concept would you like explained?",
      reason: "Query requires user clarification.",
      used_fallback: false,
      retrieved_chunks_count: 0,
      attempts_used: 0,
    };
    const abstentionPayload = {
      status: "abstained",
      original_question: "What is the capital of France?",
      final_query: "What is the capital of France?",
      answer: "I cannot answer this based on the uploaded documents.",
      citations: [],
      clarification_question: null,
      reason: "No supporting evidence retrieved.",
      used_fallback: true,
      retrieved_chunks_count: 0,
      attempts_used: 1,
    };
    const retryPayload = {
      status: "answered",
      original_question: "compare supervised vs unsupervised",
      final_query: "supervised learning versus unsupervised learning differences",
      answer: "Supervised uses labeled data [lecture_3.pdf, Page 4].",
      citations: [
        {
          document_id: docId,
          filename: "lecture_3.pdf",
          page_number: 4,
          chunk_index: 1,
          score: 0.88,
          snippet: "Supervised learning uses labeled examples.",
        },
      ],
      clarification_question: null,
      reason: "Grounded after query refinement retry.",
      used_fallback: false,
      retrieved_chunks_count: 3,
      attempts_used: 2,
    };

    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(answeredPayload), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(clarificationPayload), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(abstentionPayload), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(retryPayload), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      );

    const { app, normalToken } = await setupGatewayApp(
      mockFetch as unknown as typeof fetch
    );

    const r1 = await request(app)
      .post("/api/agent/query")
      .set("Authorization", `Bearer ${normalToken}`)
      .send({ question: "  What did XCON save?  ", userId: "spoofed" });
    expect(r1.status).toBe(200);
    expect(r1.body).toEqual(answeredPayload);

    const [url, init] = mockFetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:8001/internal/agent/query");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>)["X-Internal-API-Key"]).toBe(
      TEST_INTERNAL_API_KEY
    );
    expect(init.body).toBe(JSON.stringify({ question: "What did XCON save?" }));

    const r2 = await request(app)
      .post("/api/agent/query")
      .set("Authorization", `Bearer ${normalToken}`)
      .send({ question: "explain?" });
    expect(r2.status).toBe(200);
    expect(r2.body).toEqual(clarificationPayload);

    const r3 = await request(app)
      .post("/api/agent/query")
      .set("Authorization", `Bearer ${normalToken}`)
      .send({ question: "What is the capital of France?" });
    expect(r3.status).toBe(200);
    expect(r3.body).toEqual(abstentionPayload);

    const r4 = await request(app)
      .post("/api/agent/query")
      .set("Authorization", `Bearer ${normalToken}`)
      .send({ question: "compare supervised vs unsupervised" });
    expect(r4.status).toBe(200);
    expect(r4.body).toEqual(retryPayload);
    expect(r4.body.attempts_used).toBe(2);
  });

  it("validates agent question payload (422) and handles Python errors (502) and timeout (504) safely", async () => {
    const abortErr = new Error("Aborted");
    abortErr.name = "AbortError";

    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            detail: `Agent upstream error ${TEST_INTERNAL_API_KEY}`,
            status_code: 500,
          }),
          { status: 500, headers: { "Content-Type": "application/json" } }
        )
      )
      .mockRejectedValueOnce(abortErr);

    const { app, normalToken } = await setupGatewayApp(
      mockFetch as unknown as typeof fetch
    );

    const rBad = await request(app)
      .post("/api/agent/query")
      .set("Authorization", `Bearer ${normalToken}`)
      .send({ question: "   " });
    expect(rBad.status).toBe(422);

    const rLong = await request(app)
      .post("/api/agent/query")
      .set("Authorization", `Bearer ${normalToken}`)
      .send({ question: "x".repeat(2001) });
    expect(rLong.status).toBe(422);

    const r502 = await request(app)
      .post("/api/agent/query")
      .set("Authorization", `Bearer ${normalToken}`)
      .send({ question: "What is PCA?" });
    expect(r502.status).toBe(502);
    expect(JSON.stringify(r502.body)).not.toContain(TEST_INTERNAL_API_KEY);
    expect(r502.body.detail).toContain("[REDACTED]");

    const r504 = await request(app)
      .post("/api/agent/query")
      .set("Authorization", `Bearer ${normalToken}`)
      .send({ question: "What is PCA?" });
    expect(r504.status).toBe(504);
  });
});
