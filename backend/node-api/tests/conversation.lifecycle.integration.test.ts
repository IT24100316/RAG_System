import crypto from "node:crypto";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { PythonAiClient } from "../src/lib/pythonAiClient.js";
import { signAccessToken, type JwtConfig } from "../src/modules/auth/jwt.service.js";
import {
  USER_ROLES,
  type CreateUserInput,
  type UserRecord,
  type UserRepository,
} from "../src/modules/auth/user.repository.js";
import {
  ConversationConflictError,
  ConversationLockLostError,
  ConversationNotFoundError,
  InvalidReplyReferenceError,
  MESSAGE_ROLES,
  TURN_STATUSES,
  type ClaimConversationInput,
  type ClaimConversationResult,
  type ConversationRecord,
  type ConversationRepository,
  type HeartbeatInput,
  type MarkUserMessageFailedInput,
  type MarkUserMessageFailedResult,
  type MessageRecord,
  type PersistFencedAssistantMessageInput,
  type PersistFencedUserMessageInput,
  type ReleaseClaimInput,
  type UpdateFencedSummaryInput,
} from "../src/modules/conversations/conversation.types.js";
import { MemoryService } from "../src/modules/conversations/memory.service.js";

const TEST_JWT_CONFIG: JwtConfig = {
  JWT_SECRET_KEY: "test-jwt-secret-key-at-least-32-bytes-long",
  JWT_ALGORITHM: "HS256",
  ACCESS_TOKEN_EXPIRE_MINUTES: 60,
};

const TEST_INTERNAL_KEY = "integration-test-internal-key-secret";

class InMemoryUserRepo implements UserRepository {
  private readonly users = new Map<string, UserRecord>();
  constructor(users: UserRecord[]) {
    for (const u of users) this.users.set(u.id, u);
  }
  async findByEmail(email: string) {
    for (const u of this.users.values()) {
      if (u.email === email.trim().toLowerCase()) return u;
    }
    return null;
  }
  async findById(id: string) {
    return this.users.get(id) ?? null;
  }
  async createUser(data: CreateUserInput): Promise<UserRecord> {
    const now = new Date();
    const rec: UserRecord = {
      id: crypto.randomUUID(),
      email: data.email.trim().toLowerCase(),
      passwordHash: data.passwordHash,
      fullName: data.fullName ?? null,
      role: data.role,
      isActive: data.isActive,
      createdAt: now,
      updatedAt: now,
    };
    this.users.set(rec.id, rec);
    return rec;
  }
}

class InMemoryFullLifecycleConversationRepo {
  public readonly conversations = new Map<string, ConversationRecord>();
  public readonly messages: MessageRecord[] = [];

  async createConversation(input: { userId: string; title?: string }): Promise<ConversationRecord> {
    const now = new Date();
    const conv: ConversationRecord = {
      id: crypto.randomUUID(),
      userId: input.userId,
      title: input.title ?? "New Conversation",
      summaryText: null,
      summarizedUntilMessageId: null,
      activeRequestId: null,
      processingHeartbeatAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.conversations.set(conv.id, conv);
    return { ...conv };
  }

  async findByIdForUser(conversationId: string, userId: string) {
    const c = this.conversations.get(conversationId);
    return c && c.userId === userId ? { ...c } : null;
  }

  async findMessageByIdForConversation(messageId: string, conversationId: string, userId: string) {
    const c = await this.findByIdForUser(conversationId, userId);
    if (!c) return null;
    const m = this.messages.find((x) => x.id === messageId && x.conversationId === conversationId);
    return m ? { ...m } : null;
  }

  async listMessagesAfterSequence(conversationId: string, userId: string, afterSequenceNumber: number) {
    const c = await this.findByIdForUser(conversationId, userId);
    if (!c) return null;
    return this.messages
      .filter((m) => m.conversationId === conversationId && m.sequenceNumber > afterSequenceNumber)
      .sort((a, b) => a.sequenceNumber - b.sequenceNumber)
      .map((m) => ({ ...m }));
  }

  async claimConversation(input: ClaimConversationInput): Promise<ClaimConversationResult> {
    const c = this.conversations.get(input.conversationId);
    if (!c || c.userId !== input.userId) throw new ConversationNotFoundError();
    if (c.activeRequestId !== null) {
      throw new ConversationConflictError("Conversation is currently processing another request.", c.activeRequestId);
    }
    c.activeRequestId = input.requestId;
    c.processingHeartbeatAt = new Date();
    c.updatedAt = new Date();
    return { conversation: { ...c }, recoveredFromRequestId: null, recoveredMessageCount: 0 };
  }

  async renewHeartbeat(input: HeartbeatInput): Promise<boolean> {
    const c = this.conversations.get(input.conversationId);
    if (!c || c.userId !== input.userId || c.activeRequestId !== input.requestId) return false;
    c.processingHeartbeatAt = new Date();
    return true;
  }

  async persistFencedUserMessage(input: PersistFencedUserMessageInput): Promise<MessageRecord> {
    const c = this.conversations.get(input.conversationId);
    if (!c || c.userId !== input.userId) throw new ConversationNotFoundError();
    if (c.activeRequestId !== input.requestId) throw new ConversationLockLostError();
    const maxSeq = this.messages
      .filter((m) => m.conversationId === input.conversationId)
      .reduce((max, m) => Math.max(max, m.sequenceNumber), 0);
    const msg: MessageRecord = {
      id: crypto.randomUUID(),
      conversationId: input.conversationId,
      role: MESSAGE_ROLES.USER,
      content: input.content,
      citationsJson: null,
      status: null,
      sequenceNumber: maxSeq + 1,
      turnStatus: TURN_STATUSES.PROCESSING,
      requestId: input.requestId,
      replyToMessageId: null,
      createdAt: new Date(),
    };
    this.messages.push(msg);
    c.updatedAt = new Date();
    return { ...msg };
  }

  async markUserMessageFailedIfFenced(input: MarkUserMessageFailedInput): Promise<MarkUserMessageFailedResult> {
    const c = this.conversations.get(input.conversationId);
    if (!c || c.userId !== input.userId) throw new ConversationNotFoundError();
    if (c.activeRequestId !== input.requestId) throw new ConversationLockLostError();
    const target = this.messages.find(
      (m) =>
        m.id === input.messageId &&
        m.conversationId === input.conversationId &&
        m.requestId === input.requestId &&
        m.role === MESSAGE_ROLES.USER &&
        m.turnStatus === TURN_STATUSES.PROCESSING
    );
    if (!target) return { updated: false };
    target.turnStatus = TURN_STATUSES.FAILED;
    c.updatedAt = new Date();
    return { updated: true };
  }

  async persistFencedAssistantMessage(input: PersistFencedAssistantMessageInput): Promise<MessageRecord> {
    const c = this.conversations.get(input.conversationId);
    if (!c || c.userId !== input.userId) throw new ConversationNotFoundError();
    if (c.activeRequestId !== input.requestId) throw new ConversationLockLostError();
    if (input.replyToMessageId && input.markReplyCompleted) {
      const replyTarget = this.messages.find(
        (m) =>
          m.id === input.replyToMessageId &&
          m.conversationId === input.conversationId &&
          m.requestId === input.requestId &&
          m.role === MESSAGE_ROLES.USER &&
          m.turnStatus === TURN_STATUSES.PROCESSING
      );
      if (!replyTarget) throw new InvalidReplyReferenceError();
      replyTarget.turnStatus = TURN_STATUSES.COMPLETED;
    }
    const maxSeq = this.messages
      .filter((m) => m.conversationId === input.conversationId)
      .reduce((max, m) => Math.max(max, m.sequenceNumber), 0);
    const msg: MessageRecord = {
      id: crypto.randomUUID(),
      conversationId: input.conversationId,
      role: MESSAGE_ROLES.ASSISTANT,
      content: input.content,
      citationsJson: (input.citationsJson as MessageRecord["citationsJson"]) ?? null,
      status: input.status ?? null,
      sequenceNumber: maxSeq + 1,
      turnStatus: input.turnStatus,
      requestId: input.requestId,
      replyToMessageId: input.replyToMessageId ?? null,
      createdAt: new Date(),
    };
    this.messages.push(msg);
    c.updatedAt = new Date();
    return { ...msg };
  }

  async updateSummaryIfFenced(input: UpdateFencedSummaryInput): Promise<ConversationRecord> {
    const c = this.conversations.get(input.conversationId);
    if (!c || c.userId !== input.userId) throw new ConversationNotFoundError();
    if (c.activeRequestId !== input.requestId) throw new ConversationLockLostError();
    c.summaryText = input.summaryText;
    c.summarizedUntilMessageId = input.summarizedUntilMessageId;
    c.updatedAt = new Date();
    return { ...c };
  }

  async releaseConversationClaim(input: ReleaseClaimInput): Promise<boolean> {
    const c = this.conversations.get(input.conversationId);
    if (!c || c.userId !== input.userId || c.activeRequestId !== input.requestId) return false;
    c.activeRequestId = null;
    c.processingHeartbeatAt = null;
    c.updatedAt = new Date();
    return true;
  }
}

describe("Phase 5.11.5 Cross-Component Agentic RAG Message Lifecycle Integration", () => {
  it("wires Express -> ConversationService -> MemoryService -> PythonAiClient (snake_case) -> SummaryService -> Repository across multi-turn + rolling summary", async () => {
    const user: UserRecord = {
      id: crypto.randomUUID(),
      email: "user@example.com",
      passwordHash: "unused",
      fullName: "Test User",
      role: USER_ROLES.USER,
      isActive: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const repo = new InMemoryFullLifecycleConversationRepo();
    const conv = await repo.createConversation({ userId: user.id, title: "Multi-turn" });

    const agentRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const summaryRequests: Array<{ url: string; body: Record<string, unknown> }> = [];

    const mockFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const urlStr = String(url);
      const parsedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (urlStr.endsWith("/internal/agent/query")) {
        agentRequests.push({ url: urlStr, body: parsedBody });
        const q = String(parsedBody.question);
        return new Response(
          JSON.stringify({
            status: "answered",
            original_question: q,
            final_query: q,
            answer: `Grounded answer for: ${q}`,
            citations: [],
            clarification_question: null,
            reason: "Grounded.",
            used_fallback: false,
            retrieved_chunks_count: 1,
            attempts_used: 1,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (urlStr.endsWith("/internal/memory/summarize")) {
        summaryRequests.push({ url: urlStr, body: parsedBody });
        return new Response(
          JSON.stringify({ summary_text: "Rolled summary of earliest turns." }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      throw new Error(`Unexpected URL: ${urlStr}`);
    });

    const pythonAiClient = new PythonAiClient({
      baseUrl: "http://127.0.0.1:8001",
      internalApiKey: TEST_INTERNAL_KEY,
      fetchImpl: mockFetch as unknown as typeof fetch,
    });

    const app = createApp({
      env: {
        FRONTEND_ORIGIN: "http://localhost:5173",
        NODE_ENV: "test",
        ...TEST_JWT_CONFIG,
        MEMORY_RECENT_TURNS_LIMIT: 2,
      },
      userRepository: new InMemoryUserRepo([user]),
      conversationRepository: repo as unknown as ConversationRepository,
      pythonAiClient,
    });
    const token = signAccessToken(user.id, { config: TEST_JWT_CONFIG });

    // Turn 1: First message (no summary, no recent turns)
    const r1 = await request(app)
      .post(`/api/conversations/${conv.id}/messages`)
      .set("Authorization", `Bearer ${token}`)
      .send({ content: "What is PCA?" });
    expect(r1.status).toBe(201);
    expect(agentRequests[0].body).toEqual({
      question: "What is PCA?",
      conversation_context: { summary_text: null, recent_turns: [] },
    });

    // Turn 2: Follow-up sees Turn 1 in snake_case recent_turns
    const r2 = await request(app)
      .post(`/api/conversations/${conv.id}/messages`)
      .set("Authorization", `Bearer ${token}`)
      .send({ content: "What are its assumptions?" });
    expect(r2.status).toBe(201);
    expect(agentRequests[1].body.conversation_context).toEqual({
      summary_text: null,
      recent_turns: [
        { user_content: "What is PCA?", assistant_content: "Grounded answer for: What is PCA?" },
      ],
    });
    expect(summaryRequests).toHaveLength(0);

    // Turn 3: Exceeds MEMORY_RECENT_TURNS_LIMIT=2 -> triggers rolling summary for Turn 1
    const r3 = await request(app)
      .post(`/api/conversations/${conv.id}/messages`)
      .set("Authorization", `Bearer ${token}`)
      .send({ content: "Give an example." });
    expect(r3.status).toBe(201);
    expect(summaryRequests).toHaveLength(1);
    expect(summaryRequests[0].body).toEqual({
      previous_summary: null,
      turns: [
        { user_content: "What is PCA?", assistant_content: "Grounded answer for: What is PCA?" },
      ],
    });

    // Turn 4: Receives summary_text + only Turn 2 & Turn 3 (Turn 1 not duplicated!)
    const r4 = await request(app)
      .post(`/api/conversations/${conv.id}/messages`)
      .set("Authorization", `Bearer ${token}`)
      .send({ content: "Summarize that." });
    expect(r4.status).toBe(201);
    expect(agentRequests[3].body.conversation_context).toEqual({
      summary_text: "Rolled summary of earliest turns.",
      recent_turns: [
        {
          user_content: "What are its assumptions?",
          assistant_content: "Grounded answer for: What are its assumptions?",
        },
        {
          user_content: "Give an example.",
          assistant_content: "Grounded answer for: Give an example.",
        },
      ],
    });

    // Verify MemoryService directly agrees and claim is released
    const memory = new MemoryService({
      conversationRepository: repo as unknown as ConversationRepository,
      recentTurnsLimit: 2,
    });
    const ctx = await memory.buildContext({ conversationId: conv.id, userId: user.id });
    expect(ctx.summaryText).toBe("Rolled summary of earliest turns.");
    expect(ctx.recentTurns).toHaveLength(2);
    expect(repo.conversations.get(conv.id)?.activeRequestId).toBeNull();
  });

  it("excludes failed turns from subsequent memory context and preserves claim release", async () => {
    const user: UserRecord = {
      id: crypto.randomUUID(),
      email: "user2@example.com",
      passwordHash: "unused",
      fullName: "Test User 2",
      role: USER_ROLES.USER,
      isActive: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const repo = new InMemoryFullLifecycleConversationRepo();
    const conv = await repo.createConversation({ userId: user.id, title: "Failure Exclusion" });

    let callNum = 0;
    const seenContexts: Array<unknown> = [];
    const mockFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      callNum += 1;
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      seenContexts.push(body.conversation_context);
      if (callNum === 1) {
        return new Response(JSON.stringify({ detail: "Upstream error" }), { status: 503 });
      }
      return new Response(
        JSON.stringify({
          status: "answered",
          original_question: body.question,
          final_query: body.question,
          answer: "Recovered answer",
          citations: [],
          clarification_question: null,
          reason: "OK",
          used_fallback: false,
          retrieved_chunks_count: 1,
          attempts_used: 1,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });

    const app = createApp({
      env: {
        FRONTEND_ORIGIN: "http://localhost:5173",
        NODE_ENV: "test",
        ...TEST_JWT_CONFIG,
      },
      userRepository: new InMemoryUserRepo([user]),
      conversationRepository: repo as unknown as ConversationRepository,
      pythonAiClient: new PythonAiClient({
        baseUrl: "http://127.0.0.1:8001",
        internalApiKey: TEST_INTERNAL_KEY,
        fetchImpl: mockFetch as unknown as typeof fetch,
      }),
    });
    const token = signAccessToken(user.id, { config: TEST_JWT_CONFIG });

    const failRes = await request(app)
      .post(`/api/conversations/${conv.id}/messages`)
      .set("Authorization", `Bearer ${token}`)
      .send({ content: "Failed turn" });
    expect(failRes.status).toBe(502);
    expect(repo.messages[0].turnStatus).toBe("failed");
    expect(repo.conversations.get(conv.id)?.activeRequestId).toBeNull();

    const retryRes = await request(app)
      .post(`/api/conversations/${conv.id}/messages`)
      .set("Authorization", `Bearer ${token}`)
      .send({ content: "Retry turn" });
    expect(retryRes.status).toBe(201);
    expect(seenContexts[1]).toEqual({ summary_text: null, recent_turns: [] });
  });
});
