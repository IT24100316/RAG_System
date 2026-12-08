import crypto from "node:crypto";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import {
  signAccessToken,
  type JwtConfig,
} from "../src/modules/auth/jwt.service.js";
import {
  USER_ROLES,
  type CreateUserInput,
  type UserRecord,
  type UserRepository,
} from "../src/modules/auth/user.repository.js";
import {
  MESSAGE_ROLES,
  TURN_STATUSES,
  type ConversationRecord,
  type ConversationRepository,
  type MessageRecord,
} from "../src/modules/conversations/conversation.types.js";

const TEST_JWT_CONFIG: JwtConfig = {
  JWT_SECRET_KEY: "test-jwt-secret-key-at-least-32-bytes-long",
  JWT_ALGORITHM: "HS256",
  ACCESS_TOKEN_EXPIRE_MINUTES: 60,
};

const TEST_ENV = {
  FRONTEND_ORIGIN: "http://localhost:5173",
  NODE_ENV: "test" as const,
  ...TEST_JWT_CONFIG,
};

class InMemoryUserRepository implements UserRepository {
  private readonly users = new Map<string, UserRecord>();

  constructor(initialUsers: UserRecord[] = []) {
    for (const user of initialUsers) {
      this.users.set(user.id, user);
    }
  }

  async findByEmail(email: string): Promise<UserRecord | null> {
    const normalized = email.trim().toLowerCase();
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
    const now = new Date();
    const record: UserRecord = {
      id: crypto.randomUUID(),
      email: data.email.trim().toLowerCase(),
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

function makeUser(overrides: Partial<UserRecord> = {}): UserRecord {
  const now = new Date("2026-12-08T07:00:00.000Z");
  return {
    id: crypto.randomUUID(),
    email: `user-${crypto.randomUUID()}@example.com`,
    passwordHash: "unused",
    fullName: "Test User",
    role: USER_ROLES.USER,
    isActive: true,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeConversation(
  overrides: Partial<ConversationRecord> = {}
): ConversationRecord {
  const now = new Date("2026-12-08T07:00:00.000Z");
  return {
    id: crypto.randomUUID(),
    userId: crypto.randomUUID(),
    title: "New Conversation",
    summaryText: "Internal rolling summary",
    summarizedUntilMessageId: crypto.randomUUID(),
    activeRequestId: crypto.randomUUID(),
    processingHeartbeatAt: now,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeMessage(overrides: Partial<MessageRecord> = {}): MessageRecord {
  return {
    id: crypto.randomUUID(),
    conversationId: crypto.randomUUID(),
    role: MESSAGE_ROLES.USER,
    content: "Hello",
    citationsJson: null,
    status: "completed",
    sequenceNumber: 1,
    turnStatus: TURN_STATUSES.COMPLETED,
    requestId: crypto.randomUUID(),
    replyToMessageId: null,
    createdAt: new Date("2026-12-08T07:00:00.000Z"),
    ...overrides,
  };
}

function createMockConversationRepo() {
  const mocks = {
    createConversation: vi.fn(),
    findByIdForUser: vi.fn(),
    listByUser: vi.fn(),
    updateTitleForUser: vi.fn(),
    deleteForUser: vi.fn(),
    listMessagesForConversation: vi.fn(),
  };

  const repo = {
    ...mocks,
    getMetadataForUser: vi.fn(),
    createMessageWithSequence: vi.fn(),
    listMessagesAfterSequence: vi.fn(),
    findMessageByIdForConversation: vi.fn(),
    listLatestMessages: vi.fn(),
    getMaxSequenceNumber: vi.fn(),
    claimConversation: vi.fn(),
    renewHeartbeat: vi.fn(),
    persistFencedUserMessage: vi.fn(),
    markUserMessageFailedIfFenced: vi.fn(),
    persistFencedAssistantMessage: vi.fn(),
    updateSummaryIfFenced: vi.fn(),
    releaseConversationClaim: vi.fn(),
  } as unknown as ConversationRepository;

  return { repo, mocks };
}

function issueToken(user: UserRecord): string {
  return signAccessToken(user.id, { config: TEST_JWT_CONFIG });
}

describe("Conversation public API routes (/api/conversations)", () => {
  it("rejects unauthenticated requests with 401 and inactive users with 403 across all endpoints", async () => {
    const inactiveUser = makeUser({ isActive: false });
    const userRepo = new InMemoryUserRepository([inactiveUser]);
    const { repo, mocks } = createMockConversationRepo();
    const app = createApp({
      env: TEST_ENV,
      userRepository: userRepo,
      conversationRepository: repo,
    });
    const inactiveToken = issueToken(inactiveUser);
    const convId = crypto.randomUUID();

    const endpoints = [
      request(app).post("/api/conversations").send({ title: "Test" }),
      request(app).get("/api/conversations"),
      request(app).get(`/api/conversations/${convId}`),
      request(app).patch(`/api/conversations/${convId}`).send({ title: "New" }),
      request(app).delete(`/api/conversations/${convId}`),
    ];

    for (const reqPromise of endpoints) {
      const res = await reqPromise;
      expect(res.status).toBe(401);
      expect(res.headers["www-authenticate"]).toBe("Bearer");
    }

    const inactiveEndpoints = [
      request(app)
        .post("/api/conversations")
        .set("Authorization", `Bearer ${inactiveToken}`)
        .send({ title: "Test" }),
      request(app)
        .get("/api/conversations")
        .set("Authorization", `Bearer ${inactiveToken}`),
      request(app)
        .get(`/api/conversations/${convId}`)
        .set("Authorization", `Bearer ${inactiveToken}`),
      request(app)
        .patch(`/api/conversations/${convId}`)
        .set("Authorization", `Bearer ${inactiveToken}`)
        .send({ title: "New" }),
      request(app)
        .delete(`/api/conversations/${convId}`)
        .set("Authorization", `Bearer ${inactiveToken}`),
    ];

    for (const reqPromise of inactiveEndpoints) {
      const res = await reqPromise;
      expect(res.status).toBe(403);
    }

    expect(mocks.createConversation).not.toHaveBeenCalled();
    expect(mocks.listByUser).not.toHaveBeenCalled();
    expect(mocks.findByIdForUser).not.toHaveBeenCalled();
    expect(mocks.updateTitleForUser).not.toHaveBeenCalled();
    expect(mocks.deleteForUser).not.toHaveBeenCalled();
  });

  it("creates a conversation (201), ignores spoofed body userId, and strips internal fields", async () => {
    const user = makeUser();
    const otherUserId = crypto.randomUUID();
    const userRepo = new InMemoryUserRepository([user]);
    const { repo, mocks } = createMockConversationRepo();
    const app = createApp({
      env: TEST_ENV,
      userRepository: userRepo,
      conversationRepository: repo,
    });
    const token = issueToken(user);
    const created = makeConversation({ userId: user.id, title: "RAG Notes" });

    mocks.createConversation.mockResolvedValueOnce(created);

    const res = await request(app)
      .post("/api/conversations")
      .set("Authorization", `Bearer ${token}`)
      .send({ title: "  RAG Notes  ", userId: otherUserId, user_id: otherUserId });

    expect(res.status).toBe(201);
    expect(mocks.createConversation).toHaveBeenCalledWith({
      userId: user.id,
      title: "RAG Notes",
    });
    expect(res.body).toEqual({
      conversation: {
        id: created.id,
        title: "RAG Notes",
        created_at: created.createdAt.toISOString(),
        updated_at: created.updatedAt.toISOString(),
      },
    });
    expect(res.body.conversation.active_request_id).toBeUndefined();
    expect(res.body.conversation.processing_heartbeat_at).toBeUndefined();
    expect(res.body.conversation.summary_text).toBeUndefined();
    expect(res.body.conversation.summarized_until_message_id).toBeUndefined();
    expect(res.body.conversation.user_id).toBeUndefined();
  });

  it("lists conversations (200) scoped to req.user.id and rejects invalid query params (422)", async () => {
    const user = makeUser();
    const userRepo = new InMemoryUserRepository([user]);
    const { repo, mocks } = createMockConversationRepo();
    const app = createApp({
      env: TEST_ENV,
      userRepository: userRepo,
      conversationRepository: repo,
    });
    const token = issueToken(user);
    const conv = makeConversation({ userId: user.id, title: "First" });

    mocks.listByUser.mockResolvedValueOnce({ conversations: [conv], total: 1 });

    const res = await request(app)
      .get(`/api/conversations?limit=10&offset=5&userId=${crypto.randomUUID()}`)
      .set("Authorization", `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(mocks.listByUser).toHaveBeenCalledWith(user.id, {
      limit: 10,
      offset: 5,
    });
    expect(res.body).toEqual({
      conversations: [
        {
          id: conv.id,
          title: "First",
          created_at: conv.createdAt.toISOString(),
          updated_at: conv.updatedAt.toISOString(),
        },
      ],
      total: 1,
      limit: 10,
      offset: 5,
    });

    const badRes = await request(app)
      .get("/api/conversations?limit=500")
      .set("Authorization", `Bearer ${token}`);
    expect(badRes.status).toBe(422);
    expect(mocks.listByUser).toHaveBeenCalledTimes(1);
  });

  it("returns conversation with ordered messages (200) and hides internal request_id", async () => {
    const user = makeUser();
    const userRepo = new InMemoryUserRepository([user]);
    const { repo, mocks } = createMockConversationRepo();
    const app = createApp({
      env: TEST_ENV,
      userRepository: userRepo,
      conversationRepository: repo,
    });
    const token = issueToken(user);
    const conv = makeConversation({ userId: user.id, title: "Detail" });
    const msg1 = makeMessage({
      conversationId: conv.id,
      sequenceNumber: 1,
      content: "Q",
    });
    const msg2 = makeMessage({
      conversationId: conv.id,
      role: MESSAGE_ROLES.ASSISTANT,
      sequenceNumber: 2,
      content: "A",
      replyToMessageId: msg1.id,
    });

    mocks.findByIdForUser.mockResolvedValueOnce(conv);
    mocks.listMessagesForConversation.mockResolvedValueOnce([msg1, msg2]);

    const res = await request(app)
      .get(`/api/conversations/${conv.id}`)
      .set("Authorization", `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(mocks.findByIdForUser).toHaveBeenCalledWith(conv.id, user.id);
    expect(mocks.listMessagesForConversation).toHaveBeenCalledWith(conv.id, user.id);
    expect(res.body.messages).toHaveLength(2);
    expect(res.body.messages[0].sequence_number).toBe(1);
    expect(res.body.messages[1].sequence_number).toBe(2);
    expect(res.body.messages[0].request_id).toBeUndefined();
    expect(res.body.messages[0].requestId).toBeUndefined();
  });

  it("updates conversation title (200) and deletes conversation (200)", async () => {
    const user = makeUser();
    const userRepo = new InMemoryUserRepository([user]);
    const { repo, mocks } = createMockConversationRepo();
    const app = createApp({
      env: TEST_ENV,
      userRepository: userRepo,
      conversationRepository: repo,
    });
    const token = issueToken(user);
    const conv = makeConversation({ userId: user.id, title: "Updated Title" });

    mocks.updateTitleForUser.mockResolvedValueOnce(conv);
    const patchRes = await request(app)
      .patch(`/api/conversations/${conv.id}`)
      .set("Authorization", `Bearer ${token}`)
      .send({ title: "  Updated Title  " });

    expect(patchRes.status).toBe(200);
    expect(mocks.updateTitleForUser).toHaveBeenCalledWith(
      conv.id,
      user.id,
      "Updated Title"
    );
    expect(patchRes.body.conversation.title).toBe("Updated Title");

    mocks.deleteForUser.mockResolvedValueOnce(true);
    const deleteRes = await request(app)
      .delete(`/api/conversations/${conv.id}`)
      .set("Authorization", `Bearer ${token}`);

    expect(deleteRes.status).toBe(200);
    expect(mocks.deleteForUser).toHaveBeenCalledWith(conv.id, user.id);
    expect(deleteRes.body).toEqual({
      deleted: true,
      conversation_id: conv.id,
    });
  });

  it("returns 422 for invalid UUIDs and invalid bodies before repository access", async () => {
    const user = makeUser();
    const userRepo = new InMemoryUserRepository([user]);
    const { repo, mocks } = createMockConversationRepo();
    const app = createApp({
      env: TEST_ENV,
      userRepository: userRepo,
      conversationRepository: repo,
    });
    const token = issueToken(user);
    const validId = crypto.randomUUID();

    expect(
      (
        await request(app)
          .get("/api/conversations/not-a-uuid")
          .set("Authorization", `Bearer ${token}`)
      ).status
    ).toBe(422);

    expect(
      (
        await request(app)
          .patch("/api/conversations/not-a-uuid")
          .set("Authorization", `Bearer ${token}`)
          .send({ title: "Valid" })
      ).status
    ).toBe(422);

    expect(
      (
        await request(app)
          .delete("/api/conversations/not-a-uuid")
          .set("Authorization", `Bearer ${token}`)
      ).status
    ).toBe(422);

    expect(
      (
        await request(app)
          .post("/api/conversations")
          .set("Authorization", `Bearer ${token}`)
          .send({ title: "   " })
      ).status
    ).toBe(422);

    expect(
      (
        await request(app)
          .patch(`/api/conversations/${validId}`)
          .set("Authorization", `Bearer ${token}`)
          .send({ title: "" })
      ).status
    ).toBe(422);

    expect(mocks.findByIdForUser).not.toHaveBeenCalled();
    expect(mocks.createConversation).not.toHaveBeenCalled();
    expect(mocks.updateTitleForUser).not.toHaveBeenCalled();
    expect(mocks.deleteForUser).not.toHaveBeenCalled();
  });

  it("returns identical 404 for missing conversations and another user's conversations (IDOR protection)", async () => {
    const userA = makeUser();
    const userB = makeUser();
    const userRepo = new InMemoryUserRepository([userA, userB]);
    const { repo, mocks } = createMockConversationRepo();
    const app = createApp({
      env: TEST_ENV,
      userRepository: userRepo,
      conversationRepository: repo,
    });
    const tokenA = issueToken(userA);
    const missingId = crypto.randomUUID();
    const userBConvId = crypto.randomUUID();

    // Missing conversation
    mocks.findByIdForUser.mockResolvedValueOnce(null);
    const missingGet = await request(app)
      .get(`/api/conversations/${missingId}`)
      .set("Authorization", `Bearer ${tokenA}`);

    // Unowned conversation owned by userB
    mocks.findByIdForUser.mockResolvedValueOnce(null);
    const idorGet = await request(app)
      .get(`/api/conversations/${userBConvId}`)
      .set("Authorization", `Bearer ${tokenA}`);

    expect(missingGet.status).toBe(404);
    expect(idorGet.status).toBe(404);
    expect(idorGet.body).toEqual(missingGet.body);

    mocks.updateTitleForUser.mockResolvedValueOnce(null);
    const idorPatch = await request(app)
      .patch(`/api/conversations/${userBConvId}`)
      .set("Authorization", `Bearer ${tokenA}`)
      .send({ title: "Hijack" });
    expect(idorPatch.status).toBe(404);
    expect(idorPatch.body).toEqual(missingGet.body);

    mocks.deleteForUser.mockResolvedValueOnce(false);
    const idorDelete = await request(app)
      .delete(`/api/conversations/${userBConvId}`)
      .set("Authorization", `Bearer ${tokenA}`);
    expect(idorDelete.status).toBe(404);
    expect(idorDelete.body).toEqual(missingGet.body);
  });

  it("forwards unexpected repository errors to centralized errorHandler without leaking stack traces", async () => {
    const user = makeUser();
    const userRepo = new InMemoryUserRepository([user]);
    const { repo, mocks } = createMockConversationRepo();
    const app = createApp({
      env: TEST_ENV,
      userRepository: userRepo,
      conversationRepository: repo,
    });
    const token = issueToken(user);

    mocks.listByUser.mockRejectedValueOnce(new Error("sensitive internal DB detail"));

    const res = await request(app)
      .get("/api/conversations")
      .set("Authorization", `Bearer ${token}`);

    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      detail: "An internal server error occurred.",
      status_code: 500,
    });
    expect(JSON.stringify(res.body)).not.toContain("sensitive internal DB detail");
  });
});

describe("POST /api/conversations/:conversationId/messages (Phase 5.11.4)", () => {
  it("validates auth (401), UUID/body (422), missing/unowned (404), conflict (409), and returns 201 DTOs without internal IDs", async () => {
    const user = makeUser();
    const userRepo = new InMemoryUserRepository([user]);
    const { repo, mocks } = createMockConversationRepo();
    const mockPythonClient = {
      queryAgent: vi.fn(async () => ({
        status: "answered",
        original_question: "What is PCA?",
        final_query: "What is PCA?",
        answer: "PCA is Principal Component Analysis [lecture_4.pdf, Page 2].",
        citations: [],
        clarification_question: null,
        reason: "Grounded.",
        used_fallback: false,
        retrieved_chunks_count: 1,
        attempts_used: 1,
      })),
      summarizeConversation: vi.fn(),
    };
    const app = createApp({
      env: TEST_ENV,
      userRepository: userRepo,
      conversationRepository: repo,
      pythonAiClient: mockPythonClient as never,
    });
    const token = issueToken(user);
    const convId = crypto.randomUUID();

    // 401 unauthenticated
    const unauth = await request(app)
      .post(`/api/conversations/${convId}/messages`)
      .send({ content: "Hello" });
    expect(unauth.status).toBe(401);

    // 422 invalid UUID & empty content
    const badUuid = await request(app)
      .post("/api/conversations/not-a-uuid/messages")
      .set("Authorization", `Bearer ${token}`)
      .send({ content: "Hello" });
    expect(badUuid.status).toBe(422);

    const badBody = await request(app)
      .post(`/api/conversations/${convId}/messages`)
      .set("Authorization", `Bearer ${token}`)
      .send({ content: "   " });
    expect(badBody.status).toBe(422);

    // 404 missing/unowned
    const {
      ConversationConflictError,
      ConversationNotFoundError,
    } = await import("../src/modules/conversations/conversation.types.js");
    (repo.claimConversation as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new ConversationNotFoundError()
    );
    const notFound = await request(app)
      .post(`/api/conversations/${convId}/messages`)
      .set("Authorization", `Bearer ${token}`)
      .send({ content: "Hello" });
    expect(notFound.status).toBe(404);

    // 409 active competing request
    (repo.claimConversation as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new ConversationConflictError()
    );
    const conflict = await request(app)
      .post(`/api/conversations/${convId}/messages`)
      .set("Authorization", `Bearer ${token}`)
      .send({ content: "Hello" });
    expect(conflict.status).toBe(409);

    // 201 happy path
    const convRecord = makeConversation({
      id: convId,
      userId: user.id,
      summaryText: null,
      summarizedUntilMessageId: null,
    });
    (repo.claimConversation as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      conversation: convRecord,
      recoveredFromRequestId: null,
      recoveredMessageCount: 0,
    });
    (repo.persistFencedUserMessage as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      id: crypto.randomUUID(),
      conversationId: convId,
      role: MESSAGE_ROLES.USER,
      content: "What is PCA?",
      citationsJson: null,
      status: null,
      sequenceNumber: 1,
      turnStatus: TURN_STATUSES.PROCESSING,
      requestId: "secret-request-id",
      replyToMessageId: null,
      createdAt: new Date("2026-12-08T07:00:00.000Z"),
    });
    mocks.findByIdForUser.mockResolvedValue(convRecord);
    (repo.listMessagesAfterSequence as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    (repo.persistFencedAssistantMessage as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      id: crypto.randomUUID(),
      conversationId: convId,
      role: MESSAGE_ROLES.ASSISTANT,
      content: "PCA is Principal Component Analysis [lecture_4.pdf, Page 2].",
      citationsJson: [],
      status: "answered",
      sequenceNumber: 2,
      turnStatus: TURN_STATUSES.COMPLETED,
      requestId: "secret-request-id",
      replyToMessageId: null,
      createdAt: new Date("2026-12-08T07:00:01.000Z"),
    });
    (repo.releaseConversationClaim as ReturnType<typeof vi.fn>).mockResolvedValueOnce(true);

    const ok = await request(app)
      .post(`/api/conversations/${convId}/messages`)
      .set("Authorization", `Bearer ${token}`)
      .send({ content: "What is PCA?" });

    expect(ok.status).toBe(201);
    expect(ok.body.user_message.turn_status).toBe("completed");
    expect(ok.body.assistant_message.status).toBe("answered");
    expect(ok.body.agent_response.status).toBe("answered");
    expect(JSON.stringify(ok.body)).not.toContain("secret-request-id");
    expect("requestId" in ok.body.user_message).toBe(false);
    expect("requestId" in ok.body.assistant_message).toBe(false);
  });
});
