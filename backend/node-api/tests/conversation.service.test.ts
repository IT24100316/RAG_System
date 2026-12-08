import crypto from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { AppError } from "../src/middleware/errorHandler.js";
import {
  conversationIdParamSchema,
  createConversationSchema,
  listConversationsQuerySchema,
  sendMessageSchema,
  updateConversationTitleSchema,
} from "../src/modules/conversations/conversation.schemas.js";
import {
  ConversationService,
  toConversationDto,
  toMessageDto,
} from "../src/modules/conversations/conversation.service.js";
import {
  ConversationNotFoundError,
  MESSAGE_ROLES,
  TURN_STATUSES,
  type ConversationRecord,
  type ConversationRepository,
  type MessageRecord,
} from "../src/modules/conversations/conversation.types.js";

function makeConversation(
  overrides: Partial<ConversationRecord> = {}
): ConversationRecord {
  const now = new Date("2026-12-08T07:00:00.000Z");
  return {
    id: crypto.randomUUID(),
    userId: crypto.randomUUID(),
    title: "New Conversation",
    summaryText: null,
    summarizedUntilMessageId: null,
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
    content: "Hello world",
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

function createMockRepository(): {
  repo: ConversationRepository;
  mocks: {
    createConversation: ReturnType<typeof vi.fn>;
    findByIdForUser: ReturnType<typeof vi.fn>;
    listByUser: ReturnType<typeof vi.fn>;
    updateTitleForUser: ReturnType<typeof vi.fn>;
    deleteForUser: ReturnType<typeof vi.fn>;
    listMessagesForConversation: ReturnType<typeof vi.fn>;
  };
} {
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
    findMessageByIdForConversation: vi.fn(),
    listLatestMessages: vi.fn(),
    getMaxSequenceNumber: vi.fn(),
    claimConversation: vi.fn(),
    renewHeartbeat: vi.fn(),
    persistFencedAssistantMessage: vi.fn(),
    updateSummaryIfFenced: vi.fn(),
    releaseConversationClaim: vi.fn(),
  } as unknown as ConversationRepository;

  return { repo, mocks };
}

describe("Conversation Zod schemas", () => {
  it("validates createConversationSchema, strips unknown fields, and rejects empty/oversized titles", () => {
    expect(createConversationSchema.parse({})).toEqual({ title: undefined });
    expect(
      createConversationSchema.parse({
        title: "  RAG Notes  ",
        userId: "attacker-id",
        activeRequestId: "fake",
      })
    ).toEqual({ title: "RAG Notes" });

    expect(createConversationSchema.safeParse({ title: "" }).success).toBe(false);
    expect(createConversationSchema.safeParse({ title: "   " }).success).toBe(false);
    expect(
      createConversationSchema.safeParse({ title: "A".repeat(256) }).success
    ).toBe(false);
    expect(
      createConversationSchema.safeParse({ title: "A".repeat(255) }).success
    ).toBe(true);
  });

  it("validates updateConversationTitleSchema", () => {
    expect(
      updateConversationTitleSchema.parse({ title: "  Renamed  ", extra: 1 })
    ).toEqual({ title: "Renamed" });
    expect(updateConversationTitleSchema.safeParse({}).success).toBe(false);
    expect(updateConversationTitleSchema.safeParse({ title: "   " }).success).toBe(
      false
    );
    expect(
      updateConversationTitleSchema.safeParse({ title: "A".repeat(256) }).success
    ).toBe(false);
  });

  it("validates listConversationsQuerySchema with defaults, coercion, bounds, and stripping", () => {
    expect(listConversationsQuerySchema.parse({})).toEqual({
      limit: 20,
      offset: 0,
    });
    expect(
      listConversationsQuerySchema.parse({
        limit: "50",
        offset: "10",
        userId: "ignored",
      })
    ).toEqual({ limit: 50, offset: 10 });

    expect(listConversationsQuerySchema.safeParse({ limit: 0 }).success).toBe(false);
    expect(listConversationsQuerySchema.safeParse({ limit: 101 }).success).toBe(false);
    expect(listConversationsQuerySchema.safeParse({ offset: -1 }).success).toBe(false);
    expect(listConversationsQuerySchema.safeParse({ limit: 1.5 }).success).toBe(false);
    expect(listConversationsQuerySchema.safeParse({ offset: 2.5 }).success).toBe(false);
    expect(listConversationsQuerySchema.safeParse({ limit: "abc" }).success).toBe(
      false
    );
  });

  it("validates conversationIdParamSchema", () => {
    const id = crypto.randomUUID();
    expect(conversationIdParamSchema.parse(`  ${id}  `)).toBe(id);
    expect(conversationIdParamSchema.safeParse("not-a-uuid").success).toBe(false);
  });

  it("validates sendMessageSchema, trims content, enforces 1..2000 length, and strips unknown fields", () => {
    expect(
      sendMessageSchema.parse({
        content: "  What is RAG?  ",
        userId: "spoofed",
        requestId: "spoofed",
      })
    ).toEqual({ content: "What is RAG?" });

    expect(sendMessageSchema.safeParse({}).success).toBe(false);
    expect(sendMessageSchema.safeParse({ content: "   " }).success).toBe(false);
    expect(
      sendMessageSchema.safeParse({ content: "A".repeat(2001) }).success
    ).toBe(false);
    expect(
      sendMessageSchema.safeParse({ content: "A".repeat(2000) }).success
    ).toBe(true);
  });
});

describe("Conversation & Message DTO mappers", () => {
  it("maps ConversationRecord to ConversationDto without exposing internal concurrency or user fields", () => {
    const record = makeConversation({
      title: "Project Plan",
      summaryText: "Summary",
      summarizedUntilMessageId: crypto.randomUUID(),
    });

    const dto = toConversationDto(record);

    expect(dto).toEqual({
      id: record.id,
      title: "Project Plan",
      created_at: record.createdAt.toISOString(),
      updated_at: record.updatedAt.toISOString(),
    });
    expect("summary_text" in dto).toBe(false);
    expect("summaryText" in dto).toBe(false);
    expect("summarized_until_message_id" in dto).toBe(false);
    expect("summarizedUntilMessageId" in dto).toBe(false);
    expect("activeRequestId" in dto).toBe(false);
    expect("active_request_id" in dto).toBe(false);
    expect("processingHeartbeatAt" in dto).toBe(false);
    expect("processing_heartbeat_at" in dto).toBe(false);
    expect("userId" in dto).toBe(false);
    expect("user_id" in dto).toBe(false);
  });

  it("maps MessageRecord to MessageDto without exposing internal requestId and preserves null citations", () => {
    const record = makeMessage({
      role: MESSAGE_ROLES.ASSISTANT,
      citationsJson: [{ document_id: "doc-1", page_number: 2 }],
      replyToMessageId: crypto.randomUUID(),
    });

    const dto = toMessageDto(record);

    expect(dto).toEqual({
      id: record.id,
      conversation_id: record.conversationId,
      role: MESSAGE_ROLES.ASSISTANT,
      content: record.content,
      citations: [{ document_id: "doc-1", page_number: 2 }],
      status: record.status,
      sequence_number: record.sequenceNumber,
      turn_status: record.turnStatus,
      reply_to_message_id: record.replyToMessageId,
      created_at: record.createdAt.toISOString(),
    });
    expect("requestId" in dto).toBe(false);
    expect("request_id" in dto).toBe(false);

    const nullCitationsDto = toMessageDto(makeMessage({ citationsJson: null }));
    expect(nullCitationsDto.citations).toBeNull();
  });
});

describe("ConversationService", () => {
  it("creates a conversation with explicit or default title scoped to authenticated userId", async () => {
    const { repo, mocks } = createMockRepository();
    const service = new ConversationService({ conversationRepository: repo });
    const userId = crypto.randomUUID();
    const created = makeConversation({ userId, title: "New Conversation" });

    mocks.createConversation.mockResolvedValueOnce(created);
    const dto = await service.createConversation(userId, { userId: "spoofed" });

    expect(mocks.createConversation).toHaveBeenCalledWith({
      userId,
      title: undefined,
    });
    expect(dto.id).toBe(created.id);
    expect("active_request_id" in dto).toBe(false);

    mocks.createConversation.mockResolvedValueOnce(created);
    await service.createConversation(userId, undefined);
    expect(mocks.createConversation).toHaveBeenLastCalledWith({
      userId,
      title: undefined,
    });

    await expect(
      service.createConversation(userId, { title: "   " })
    ).rejects.toMatchObject({ statusCode: 422 });
  });

  it("lists conversations with default and custom pagination", async () => {
    const { repo, mocks } = createMockRepository();
    const service = new ConversationService({ conversationRepository: repo });
    const userId = crypto.randomUUID();
    const conv = makeConversation({ userId });

    mocks.listByUser.mockResolvedValueOnce({ conversations: [conv], total: 1 });
    const res = await service.listConversations(userId, {});

    expect(mocks.listByUser).toHaveBeenCalledWith(userId, { limit: 20, offset: 0 });
    expect(res).toEqual({
      conversations: [toConversationDto(conv)],
      total: 1,
      limit: 20,
      offset: 0,
    });

    await expect(
      service.listConversations(userId, { limit: 500 })
    ).rejects.toMatchObject({ statusCode: 422 });
  });

  it("gets owned conversation and messages, and throws 404 when missing or unowned", async () => {
    const { repo, mocks } = createMockRepository();
    const service = new ConversationService({ conversationRepository: repo });
    const userId = crypto.randomUUID();
    const conv = makeConversation({ userId });
    const msg = makeMessage({ conversationId: conv.id });

    mocks.findByIdForUser.mockResolvedValueOnce(conv);
    mocks.listMessagesForConversation.mockResolvedValueOnce([msg]);

    const detail = await service.getConversationWithMessages(userId, conv.id);
    expect(detail).toEqual({
      conversation: toConversationDto(conv),
      messages: [toMessageDto(msg)],
    });

    mocks.findByIdForUser.mockResolvedValueOnce(null);
    await expect(
      service.getConversationWithMessages(userId, crypto.randomUUID())
    ).rejects.toMatchObject({
      name: "AppError",
      statusCode: 404,
      message: "Conversation not found.",
    });

    await expect(
      service.getConversationWithMessages(userId, "bad-uuid")
    ).rejects.toMatchObject({ statusCode: 422 });
  });

  it("updates owned conversation title and maps missing/unowned to 404", async () => {
    const { repo, mocks } = createMockRepository();
    const service = new ConversationService({ conversationRepository: repo });
    const userId = crypto.randomUUID();
    const conv = makeConversation({ userId, title: "Updated" });

    mocks.updateTitleForUser.mockResolvedValueOnce(conv);
    const updated = await service.updateConversationTitle(userId, conv.id, {
      title: "  Updated  ",
    });
    expect(updated.title).toBe("Updated");
    expect(mocks.updateTitleForUser).toHaveBeenCalledWith(
      conv.id,
      userId,
      "Updated"
    );

    mocks.updateTitleForUser.mockResolvedValueOnce(null);
    await expect(
      service.updateConversationTitle(userId, conv.id, { title: "Updated" })
    ).rejects.toMatchObject({ statusCode: 404 });

    mocks.updateTitleForUser.mockRejectedValueOnce(new ConversationNotFoundError());
    await expect(
      service.updateConversationTitle(userId, conv.id, { title: "Updated" })
    ).rejects.toMatchObject({ statusCode: 404 });

    await expect(
      service.updateConversationTitle(userId, conv.id, { title: "   " })
    ).rejects.toMatchObject({ statusCode: 422 });

    await expect(
      service.updateConversationTitle(userId, conv.id, { title: "A".repeat(256) })
    ).rejects.toMatchObject({ statusCode: 422 });
  });

  it("deletes owned conversation, returns 422 for invalid UUID, and throws 404 when missing or unowned", async () => {
    const { repo, mocks } = createMockRepository();
    const service = new ConversationService({ conversationRepository: repo });
    const userId = crypto.randomUUID();
    const convId = crypto.randomUUID();

    await expect(
      service.deleteConversation(userId, "not-a-uuid")
    ).rejects.toMatchObject({ statusCode: 422 });
    expect(mocks.deleteForUser).not.toHaveBeenCalled();

    mocks.deleteForUser.mockResolvedValueOnce(true);
    expect(await service.deleteConversation(userId, convId)).toEqual({
      deleted: true,
      conversation_id: convId,
    });

    mocks.deleteForUser.mockResolvedValueOnce(false);
    await expect(service.deleteConversation(userId, convId)).rejects.toMatchObject({
      statusCode: 404,
    });
  });

  it("propagates unexpected repository errors unchanged", async () => {
    const { repo, mocks } = createMockRepository();
    const service = new ConversationService({ conversationRepository: repo });
    const unexpected = new Error("DB down");

    mocks.listByUser.mockRejectedValueOnce(unexpected);
    await expect(
      service.listConversations(crypto.randomUUID(), {})
    ).rejects.toBe(unexpected);
  });

  it("throws 401 AppError if caller passes an invalid userId", async () => {
    const { repo } = createMockRepository();
    const service = new ConversationService({ conversationRepository: repo });

    await expect(service.listConversations("not-a-uuid", {})).rejects.toBeInstanceOf(
      AppError
    );
    await expect(service.listConversations("not-a-uuid", {})).rejects.toMatchObject({
      statusCode: 401,
    });
  });
});

describe("ConversationService.sendMessage (Phase 5.11.4)", () => {
  function setupSendMessageHarness() {
    const conversationId = crypto.randomUUID();
    const userId = crypto.randomUUID();
    const requestId = crypto.randomUUID();
    const callOrder: string[] = [];

    const repoMocks = {
      createConversation: vi.fn(),
      findByIdForUser: vi.fn(),
      listByUser: vi.fn(),
      updateTitleForUser: vi.fn(),
      deleteForUser: vi.fn(),
      getMetadataForUser: vi.fn(),
      createMessageWithSequence: vi.fn(),
      listMessagesForConversation: vi.fn(),
      listMessagesAfterSequence: vi.fn(),
      findMessageByIdForConversation: vi.fn(),
      listLatestMessages: vi.fn(),
      getMaxSequenceNumber: vi.fn(),
      claimConversation: vi.fn(async () => {
        callOrder.push("claim");
        return {
          conversation: makeConversation({ id: conversationId, userId, activeRequestId: requestId }),
          recoveredFromRequestId: null,
          recoveredMessageCount: 0,
        };
      }),
      renewHeartbeat: vi.fn(async () => true),
      persistFencedUserMessage: vi.fn(async () => {
        callOrder.push("persist_user");
        return makeMessage({
          id: "11111111-1111-4111-8111-111111111111",
          conversationId,
          role: MESSAGE_ROLES.USER,
          content: "What about its limitations?",
          sequenceNumber: 3,
          turnStatus: TURN_STATUSES.PROCESSING,
          requestId,
        });
      }),
      markUserMessageFailedIfFenced: vi.fn(async () => {
        callOrder.push("mark_user_failed");
        return { updated: true };
      }),
      persistFencedAssistantMessage: vi.fn(async (input) => {
        callOrder.push("persist_assistant");
        return makeMessage({
          id: "22222222-2222-4222-8222-222222222222",
          conversationId,
          role: MESSAGE_ROLES.ASSISTANT,
          content: input.content,
          citationsJson: input.citationsJson ?? null,
          status: input.status ?? null,
          sequenceNumber: 4,
          turnStatus: TURN_STATUSES.COMPLETED,
          requestId,
          replyToMessageId: input.replyToMessageId ?? null,
        });
      }),
      updateSummaryIfFenced: vi.fn(),
      releaseConversationClaim: vi.fn(async () => {
        callOrder.push("release");
        return true;
      }),
    };

    const memoryService = {
      buildContext: vi.fn(async () => {
        callOrder.push("build_context");
        return {
          conversationId,
          summaryText: "Discussed PCA basics.",
          recentTurns: [{ userContent: "What is PCA?", assistantContent: "Dimensionality reduction." }],
        };
      }),
    };

    const pythonAiClient = {
      queryAgent: vi.fn(async () => {
        callOrder.push("query_agent");
        return {
          status: "answered" as const,
          original_question: "What about its limitations?",
          final_query: "What are the limitations of PCA?",
          answer: "PCA assumes linear variance [Lecture_04.pdf, Page 7].",
          citations: [
            {
              document_id: "33333333-3333-4333-8333-333333333333",
              filename: "Lecture_04.pdf",
              page_number: 7,
              chunk_index: 1,
              score: 0.9,
              snippet: "PCA assumes linear variance.",
            },
          ],
          clarification_question: null,
          reason: "Grounded.",
          used_fallback: false,
          retrieved_chunks_count: 1,
          attempts_used: 1,
        };
      }),
    };

    const summaryService = {
      generateAndPersistSummary: vi.fn(async () => {
        callOrder.push("summary");
        return {
          status: "skipped" as const,
          reason: "no_summarizable_turns" as const,
          conversationId,
          summaryText: "Discussed PCA basics.",
          summarizedUntilMessageId: null,
          summarizedTurnsCount: 0 as const,
          recentTurnsCount: 2,
        };
      }),
    };

    const service = new ConversationService({
      conversationRepository: repoMocks as unknown as ConversationRepository,
      memoryService: memoryService as never,
      summaryService: summaryService as never,
      pythonAiClient: pythonAiClient as never,
      heartbeatIntervalMs: 50,
      generateRequestId: () => requestId,
    });

    return {
      conversationId,
      userId,
      requestId,
      callOrder,
      repoMocks,
      memoryService,
      pythonAiClient,
      summaryService,
      service,
    };
  }

  it("orchestrates the full message lifecycle in exact order and returns DTOs without internal IDs", async () => {
    const h = setupSendMessageHarness();

    const result = await h.service.sendMessage(h.userId, h.conversationId, {
      content: "  What about its limitations?  ",
    });

    expect(h.callOrder).toEqual([
      "claim",
      "persist_user",
      "build_context",
      "query_agent",
      "persist_assistant",
      "summary",
      "release",
    ]);
    expect(h.pythonAiClient.queryAgent).toHaveBeenCalledWith({
      question: "What about its limitations?",
      conversationContext: {
        summaryText: "Discussed PCA basics.",
        recentTurns: [{ userContent: "What is PCA?", assistantContent: "Dimensionality reduction." }],
      },
    });
    expect(h.repoMocks.persistFencedAssistantMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: h.conversationId,
        userId: h.userId,
        requestId: h.requestId,
        status: "answered",
        turnStatus: TURN_STATUSES.COMPLETED,
        replyToMessageId: "11111111-1111-4111-8111-111111111111",
        markReplyCompleted: true,
      })
    );
    expect(result.user_message.turn_status).toBe("completed");
    expect(result.assistant_message.turn_status).toBe("completed");
    expect(result.assistant_message.citations).toHaveLength(1);
    expect("requestId" in result.user_message).toBe(false);
    expect("requestId" in result.assistant_message).toBe(false);
  });

  it("derives safe non-empty assistant content across all Agentic RAG statuses and empty-answer fallback", async () => {
    const h = setupSendMessageHarness();

    // clarification_needed -> clarification_question
    h.pythonAiClient.queryAgent.mockResolvedValueOnce({
      status: "clarification_needed",
      original_question: "Explain it",
      final_query: null,
      answer: "",
      citations: [],
      clarification_question: "Which algorithm did you mean?",
      reason: "Ambiguous pronoun.",
      used_fallback: false,
      retrieved_chunks_count: 0,
      attempts_used: 0,
    });
    const clar = await h.service.sendMessage(h.userId, h.conversationId, { content: "Explain it" });
    expect(clar.assistant_message.content).toBe("Which algorithm did you mean?");
    expect(clar.assistant_message.status).toBe("clarification_needed");

    // invalid_query -> reason
    h.pythonAiClient.queryAgent.mockResolvedValueOnce({
      status: "invalid_query",
      original_question: "???",
      final_query: null,
      answer: "",
      citations: [],
      clarification_question: null,
      reason: "Please provide a valid question.",
      used_fallback: false,
      retrieved_chunks_count: 0,
      attempts_used: 0,
    });
    const inv = await h.service.sendMessage(h.userId, h.conversationId, { content: "???" });
    expect(inv.assistant_message.content).toBe("Please provide a valid question.");

    // error with all empty fields -> safe fallback
    h.pythonAiClient.queryAgent.mockResolvedValueOnce({
      status: "error",
      original_question: "Q",
      final_query: null,
      answer: "   ",
      citations: [],
      clarification_question: null,
      reason: null,
      used_fallback: true,
      retrieved_chunks_count: 0,
      attempts_used: 0,
    });
    const errRes = await h.service.sendMessage(h.userId, h.conversationId, { content: "Q" });
    expect(errRes.assistant_message.content.length).toBeGreaterThan(0);
    expect(errRes.assistant_message.status).toBe("error");
  });

  it("marks user message failed and releases claim on Python 502/504 failure", async () => {
    const { PythonAiClientError } = await import("../src/lib/pythonAiClient.js");
    const h = setupSendMessageHarness();
    h.pythonAiClient.queryAgent.mockRejectedValueOnce(
      new PythonAiClientError("Python timed out", 504, "PYTHON_AI_TIMEOUT")
    );

    await expect(
      h.service.sendMessage(h.userId, h.conversationId, { content: "Slow question" })
    ).rejects.toMatchObject({ statusCode: 504 });

    expect(h.repoMocks.persistFencedAssistantMessage).not.toHaveBeenCalled();
    expect(h.repoMocks.markUserMessageFailedIfFenced).toHaveBeenCalledWith({
      conversationId: h.conversationId,
      userId: h.userId,
      requestId: h.requestId,
      messageId: "11111111-1111-4111-8111-111111111111",
    });
    expect(h.repoMocks.releaseConversationClaim).toHaveBeenCalledTimes(1);
  });

  it("rejects with 409 when heartbeat reports claim lost or assistant persistence hits ConversationLockLostError", async () => {
    const { ConversationLockLostError } = await import(
      "../src/modules/conversations/conversation.types.js"
    );
    const h = setupSendMessageHarness();
    h.repoMocks.renewHeartbeat.mockResolvedValueOnce(false);
    h.pythonAiClient.queryAgent.mockImplementationOnce(
      () =>
        new Promise((resolve) =>
          setTimeout(
            () =>
              resolve({
                status: "answered",
                original_question: "Q",
                final_query: "Q",
                answer: "A",
                citations: [],
                clarification_question: null,
                reason: null,
                used_fallback: false,
                retrieved_chunks_count: 0,
                attempts_used: 1,
              }),
            90
          )
        )
    );

    await expect(
      h.service.sendMessage(h.userId, h.conversationId, { content: "Q" })
    ).rejects.toMatchObject({ statusCode: 409 });

    expect(h.repoMocks.persistFencedAssistantMessage).not.toHaveBeenCalled();
    expect(h.repoMocks.markUserMessageFailedIfFenced).not.toHaveBeenCalled();
    expect(h.repoMocks.releaseConversationClaim).toHaveBeenCalledTimes(1);

    // Also test ConversationLockLostError thrown by persistFencedAssistantMessage
    const h2 = setupSendMessageHarness();
    h2.repoMocks.persistFencedAssistantMessage.mockRejectedValueOnce(
      new ConversationLockLostError()
    );
    await expect(
      h2.service.sendMessage(h2.userId, h2.conversationId, { content: "Q" })
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it("tolerates heartbeat throw and best-effort summary failure, but propagates ConversationLockLostError from summary", async () => {
    const { ConversationLockLostError } = await import(
      "../src/modules/conversations/conversation.types.js"
    );
    const h = setupSendMessageHarness();
    h.repoMocks.renewHeartbeat.mockRejectedValueOnce(new Error("transient hb error"));
    h.summaryService.generateAndPersistSummary.mockRejectedValueOnce(
      new Error("Gemini summary outage")
    );
    h.pythonAiClient.queryAgent.mockImplementationOnce(
      () =>
        new Promise((resolve) =>
          setTimeout(
            () =>
              resolve({
                status: "answered",
                original_question: "Q",
                final_query: "Q",
                answer: "Success answer",
                citations: [],
                clarification_question: null,
                reason: null,
                used_fallback: false,
                retrieved_chunks_count: 0,
                attempts_used: 1,
              }),
            80
          )
        )
    );

    const ok = await h.service.sendMessage(h.userId, h.conversationId, { content: "Q" });
    expect(ok.assistant_message.content).toBe("Success answer");

    // ConversationLockLostError during summary must NOT be swallowed
    const h2 = setupSendMessageHarness();
    h2.summaryService.generateAndPersistSummary.mockRejectedValueOnce(
      new ConversationLockLostError()
    );
    await expect(
      h2.service.sendMessage(h2.userId, h2.conversationId, { content: "Q" })
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it("waits for an in-flight heartbeat to settle before releasing the claim and stops scheduling new heartbeats", async () => {
    const h = setupSendMessageHarness();
    let resolveHeartbeat!: (val: boolean) => void;
    let heartbeatStarted = false;
    let resolveQueryReadyForReturn!: () => void;
    const queryReadyForReturn = new Promise<void>((r) => {
      resolveQueryReadyForReturn = r;
    });

    const events: string[] = [];

    h.repoMocks.renewHeartbeat.mockImplementationOnce(() => {
      heartbeatStarted = true;
      events.push("heartbeat_started");
      resolveQueryReadyForReturn();
      return new Promise<boolean>((resolve) => {
        resolveHeartbeat = (val: boolean) => {
          events.push("heartbeat_settled");
          resolve(val);
        };
      });
    });

    h.pythonAiClient.queryAgent.mockImplementationOnce(async () => {
      await queryReadyForReturn;
      events.push("query_resolved");
      return {
        status: "answered" as const,
        original_question: "Q",
        final_query: "Q",
        answer: "Answer",
        citations: [],
        clarification_question: null,
        reason: null,
        used_fallback: false,
        retrieved_chunks_count: 0,
        attempts_used: 1,
      };
    });

    h.repoMocks.releaseConversationClaim.mockImplementationOnce(async () => {
      events.push("release_called");
      return true;
    });

    const serviceWithFastHb = new ConversationService({
      conversationRepository: h.repoMocks as unknown as ConversationRepository,
      memoryService: h.memoryService as never,
      summaryService: h.summaryService as never,
      pythonAiClient: h.pythonAiClient as never,
      heartbeatIntervalMs: 10,
      heartbeatCleanupTimeoutMs: 1_000,
      generateRequestId: () => h.requestId,
    });

    const sendPromise = serviceWithFastHb.sendMessage(h.userId, h.conversationId, {
      content: "Q",
    });

    // Wait until heartbeat has started and queryAgent has resolved, then verify release hasn't run yet
    await queryReadyForReturn;
    await new Promise((r) => setTimeout(r, 25));
    expect(heartbeatStarted).toBe(true);
    expect(events).not.toContain("release_called");

    resolveHeartbeat(true);
    const res = await sendPromise;
    expect(res.assistant_message.content).toBe("Answer");
    expect(events).toEqual([
      "heartbeat_started",
      "query_resolved",
      "heartbeat_settled",
      "release_called",
    ]);
    expect(h.repoMocks.renewHeartbeat).toHaveBeenCalledTimes(1);
  });

  it("bounds waiting on an uncontrolled heartbeat promise and preserves original error when cleanup fails", async () => {
    const { PythonAiClientError } = await import("../src/lib/pythonAiClient.js");
    const h = setupSendMessageHarness();
    let resolveHeartbeatStarted!: () => void;
    const heartbeatStarted = new Promise<void>((r) => {
      resolveHeartbeatStarted = r;
    });

    // Never-resolving heartbeat promise
    h.repoMocks.renewHeartbeat.mockImplementationOnce(() => {
      resolveHeartbeatStarted();
      return new Promise<boolean>(() => {});
    });

    h.pythonAiClient.queryAgent.mockImplementationOnce(async () => {
      await heartbeatStarted;
      throw new PythonAiClientError("Python 504", 504, "PYTHON_AI_TIMEOUT");
    });

    h.repoMocks.releaseConversationClaim.mockRejectedValueOnce(
      new Error("Release DB error")
    );

    const serviceWithBoundedCleanup = new ConversationService({
      conversationRepository: h.repoMocks as unknown as ConversationRepository,
      memoryService: h.memoryService as never,
      summaryService: h.summaryService as never,
      pythonAiClient: h.pythonAiClient as never,
      heartbeatIntervalMs: 10,
      heartbeatCleanupTimeoutMs: 30,
      generateRequestId: () => h.requestId,
    });

    await expect(
      serviceWithBoundedCleanup.sendMessage(h.userId, h.conversationId, {
        content: "Q",
      })
    ).rejects.toMatchObject({ statusCode: 504 });

    expect(h.repoMocks.markUserMessageFailedIfFenced).toHaveBeenCalledTimes(1);
    expect(h.repoMocks.releaseConversationClaim).toHaveBeenCalledTimes(1);
  });
});
