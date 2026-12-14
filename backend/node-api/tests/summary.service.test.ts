import crypto from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  MAX_SUMMARY_TEXT_LENGTH,
  PythonAiClient,
  PythonAiClientError,
} from "../src/lib/pythonAiClient.js";
import {
  ConversationLockLostError,
  MESSAGE_ROLES,
  TURN_STATUSES,
  type ConversationRecord,
  type ConversationRepository,
  type MessageRecord,
} from "../src/modules/conversations/conversation.types.js";
import { MemoryService } from "../src/modules/conversations/memory.service.js";
import { SummaryService } from "../src/modules/conversations/summary.service.js";

function makeConversation(
  overrides: Partial<ConversationRecord> = {}
): ConversationRecord {
  const now = new Date("2026-12-08T08:45:00.000Z");
  return {
    id: crypto.randomUUID(),
    userId: crypto.randomUUID(),
    title: "Summary Test",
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
    content: "Msg",
    citationsJson: null,
    status: "completed",
    sequenceNumber: 1,
    turnStatus: TURN_STATUSES.COMPLETED,
    requestId: crypto.randomUUID(),
    replyToMessageId: null,
    createdAt: new Date("2026-12-08T08:45:00.000Z"),
    ...overrides,
  };
}

function makeTurnPair(conversationId: string, userSeq: number, assistantSeq: number) {
  const reqId = crypto.randomUUID();
  const user = makeMessage({
    conversationId,
    role: MESSAGE_ROLES.USER,
    content: `User question ${userSeq}`,
    sequenceNumber: userSeq,
    turnStatus: TURN_STATUSES.COMPLETED,
    requestId: reqId,
  });
  const assistant = makeMessage({
    conversationId,
    role: MESSAGE_ROLES.ASSISTANT,
    content: `Assistant answer ${assistantSeq}`,
    sequenceNumber: assistantSeq,
    turnStatus: TURN_STATUSES.COMPLETED,
    requestId: reqId,
    replyToMessageId: user.id,
  });
  return { user, assistant };
}

function createMockRepo() {
  const mocks = {
    findByIdForUser: vi.fn(),
    findMessageByIdForConversation: vi.fn(),
    listMessagesAfterSequence: vi.fn(),
    updateSummaryIfFenced: vi.fn(),
  };

  const repo = {
    ...mocks,
    createConversation: vi.fn(),
    listByUser: vi.fn(),
    updateTitleForUser: vi.fn(),
    deleteForUser: vi.fn(),
    getMetadataForUser: vi.fn(),
    createMessageWithSequence: vi.fn(),
    listMessagesForConversation: vi.fn(),
    listLatestMessages: vi.fn(),
    getMaxSequenceNumber: vi.fn(),
    claimConversation: vi.fn(),
    renewHeartbeat: vi.fn(),
    persistFencedAssistantMessage: vi.fn(),
    releaseConversationClaim: vi.fn(),
  } as unknown as ConversationRepository;

  return { repo, mocks };
}

describe("PythonAiClient.summarizeConversation()", () => {
  it("posts snake_case payload without DB IDs to /internal/memory/summarize with X-Internal-API-Key", async () => {
    const fetchMock = vi.fn(async () => {
      return new Response(JSON.stringify({ summary_text: "  Concise summary.  " }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const client = new PythonAiClient({
      baseUrl: "http://127.0.0.1:8001",
      internalApiKey: "secret-internal-key",
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const res = await client.summarizeConversation({
      previousSummary: "Earlier summary.",
      turns: [{ userContent: "What is PCA?", assistantContent: "PCA reduces dimensions." }],
    });

    expect(res).toEqual({ summaryText: "Concise summary." });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:8001/internal/memory/summarize");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>)["X-Internal-API-Key"]).toBe(
      "secret-internal-key"
    );

    const parsedBody = JSON.parse(init.body as string);
    expect(parsedBody).toEqual({
      previous_summary: "Earlier summary.",
      turns: [{ user_content: "What is PCA?", assistant_content: "PCA reduces dimensions." }],
    });
    expect(parsedBody.conversation_id).toBeUndefined();
    expect(parsedBody.user_id).toBeUndefined();
    expect(parsedBody.summarized_until_message_id).toBeUndefined();
  });

  it("rejects empty turns, empty/invalid/oversized summary responses, HTTP errors, and timeouts", async () => {
    const clientNoop = new PythonAiClient({
      baseUrl: "http://127.0.0.1:8001",
      internalApiKey: "secret-key",
      fetchImpl: vi.fn() as unknown as typeof fetch,
    });
    await expect(
      clientNoop.summarizeConversation({ previousSummary: null, turns: [] })
    ).rejects.toMatchObject({ statusCode: 422, code: "PYTHON_AI_INVALID_REQUEST" });

    // Empty summary_text
    const emptyClient = new PythonAiClient({
      baseUrl: "http://127.0.0.1:8001",
      internalApiKey: "secret-key",
      fetchImpl: vi.fn(async () => new Response(JSON.stringify({ summary_text: "   " }), { status: 200 })) as unknown as typeof fetch,
    });
    await expect(
      emptyClient.summarizeConversation({
        previousSummary: null,
        turns: [{ userContent: "Q", assistantContent: "A" }],
      })
    ).rejects.toMatchObject({ statusCode: 502, code: "PYTHON_AI_INVALID_RESPONSE" });

    // Invalid response shape
    const badShapeClient = new PythonAiClient({
      baseUrl: "http://127.0.0.1:8001",
      internalApiKey: "secret-key",
      fetchImpl: vi.fn(async () => new Response(JSON.stringify({ wrong_key: "x" }), { status: 200 })) as unknown as typeof fetch,
    });
    await expect(
      badShapeClient.summarizeConversation({
        previousSummary: null,
        turns: [{ userContent: "Q", assistantContent: "A" }],
      })
    ).rejects.toMatchObject({ statusCode: 502, code: "PYTHON_AI_INVALID_RESPONSE" });

    // Oversized summary_text
    const oversizedClient = new PythonAiClient({
      baseUrl: "http://127.0.0.1:8001",
      internalApiKey: "secret-key",
      fetchImpl: vi.fn(
        async () =>
          new Response(JSON.stringify({ summary_text: "A".repeat(MAX_SUMMARY_TEXT_LENGTH + 1) }), {
            status: 200,
          })
      ) as unknown as typeof fetch,
    });
    await expect(
      oversizedClient.summarizeConversation({
        previousSummary: null,
        turns: [{ userContent: "Q", assistantContent: "A" }],
      })
    ).rejects.toMatchObject({ statusCode: 502, code: "PYTHON_AI_INVALID_RESPONSE" });

    // HTTP 503 with secret redaction
    const httpErrClient = new PythonAiClient({
      baseUrl: "http://127.0.0.1:8001",
      internalApiKey: "secret-key",
      fetchImpl: vi.fn(
        async () =>
          new Response(JSON.stringify({ detail: "Failed with secret-key" }), { status: 503 })
      ) as unknown as typeof fetch,
    });
    await expect(
      httpErrClient.summarizeConversation({
        previousSummary: null,
        turns: [{ userContent: "Q", assistantContent: "A" }],
      })
    ).rejects.toMatchObject({
      statusCode: 502,
      code: "PYTHON_AI_HTTP_ERROR",
      message: "Failed with [REDACTED]",
    });

    // AbortError timeout -> 504
    const timeoutClient = new PythonAiClient({
      baseUrl: "http://127.0.0.1:8001",
      internalApiKey: "secret-key",
      fetchImpl: vi.fn(async () => {
        const err = new Error("Aborted");
        err.name = "AbortError";
        throw err;
      }) as unknown as typeof fetch,
    });
    await expect(
      timeoutClient.summarizeConversation({
        previousSummary: null,
        turns: [{ userContent: "Q", assistantContent: "A" }],
      })
    ).rejects.toMatchObject({ statusCode: 504, code: "PYTHON_AI_TIMEOUT" });
  });
});

describe("SummaryService.generateAndPersistSummary()", () => {
  it("skips Python and persistence when there are no summarizable overflow turns", async () => {
    const { repo, mocks } = createMockRepo();
    const memoryService = new MemoryService({ conversationRepository: repo, recentTurnsLimit: 6 });
    const summarizeConversation = vi.fn();
    const pythonClient = { summarizeConversation } as unknown as PythonAiClient;
    const summaryService = new SummaryService({
      conversationRepository: repo,
      memoryService,
      pythonAiClient: pythonClient,
    });

    const userId = crypto.randomUUID();
    const conv = makeConversation({ userId, summaryText: "Existing." });
    mocks.findByIdForUser.mockResolvedValueOnce(conv);
    mocks.listMessagesAfterSequence.mockResolvedValueOnce([]);

    const result = await summaryService.generateAndPersistSummary({
      conversationId: conv.id,
      userId,
      requestId: crypto.randomUUID(),
    });

    expect(result).toEqual({
      status: "skipped",
      reason: "no_summarizable_turns",
      conversationId: conv.id,
      summaryText: "Existing.",
      summarizedUntilMessageId: null,
      summarizedTurnsCount: 0,
      recentTurnsCount: 0,
    });
    expect(summarizeConversation).not.toHaveBeenCalled();
    expect(mocks.updateSummaryIfFenced).not.toHaveBeenCalled();
  });

  it("sends only overflow turns and previous summary, freezes watermark, and persists atomically via updateSummaryIfFenced", async () => {
    const { repo, mocks } = createMockRepo();
    const memoryService = new MemoryService({ conversationRepository: repo, recentTurnsLimit: 2 });
    const summarizeConversation = vi.fn().mockResolvedValueOnce({
      summaryText: "Updated rolling summary.",
    });
    const pythonClient = { summarizeConversation } as unknown as PythonAiClient;
    const summaryService = new SummaryService({
      conversationRepository: repo,
      memoryService,
      pythonAiClient: pythonClient,
    });

    const userId = crypto.randomUUID();
    const requestId = crypto.randomUUID();
    const conv = makeConversation({ userId, summaryText: "Old summary.", activeRequestId: requestId });
    const pairs = [
      makeTurnPair(conv.id, 1, 2),
      makeTurnPair(conv.id, 3, 4),
      makeTurnPair(conv.id, 5, 6),
      makeTurnPair(conv.id, 7, 8),
    ];
    const frozenWatermarkId = pairs[1].assistant.id;

    mocks.findByIdForUser.mockResolvedValueOnce(conv);
    mocks.listMessagesAfterSequence.mockResolvedValueOnce(
      pairs.flatMap((p) => [p.user, p.assistant])
    );
    mocks.updateSummaryIfFenced.mockResolvedValueOnce({
      ...conv,
      summaryText: "Updated rolling summary.",
      summarizedUntilMessageId: frozenWatermarkId,
    });

    const res = await summaryService.generateAndPersistSummary({
      conversationId: conv.id,
      userId,
      requestId,
    });

    expect(summarizeConversation).toHaveBeenCalledTimes(1);
    expect(summarizeConversation).toHaveBeenCalledWith(
      {
        previousSummary: "Old summary.",
        turns: [
          { userContent: "User question 1", assistantContent: "Assistant answer 2" },
          { userContent: "User question 3", assistantContent: "Assistant answer 4" },
        ],
      },
      { timeoutMs: undefined }
    );

    expect(mocks.updateSummaryIfFenced).toHaveBeenCalledTimes(1);
    expect(mocks.updateSummaryIfFenced).toHaveBeenCalledWith({
      conversationId: conv.id,
      userId,
      requestId,
      summaryText: "Updated rolling summary.",
      summarizedUntilMessageId: frozenWatermarkId,
    });

    expect(res).toEqual({
      status: "updated",
      conversationId: conv.id,
      summaryText: "Updated rolling summary.",
      summarizedUntilMessageId: frozenWatermarkId,
      summarizedTurnsCount: 2,
      recentTurnsCount: 2,
    });
  });

  it("propagates ConversationLockLostError without retrying persistence with stale claim", async () => {
    const { repo, mocks } = createMockRepo();
    const memoryService = new MemoryService({ conversationRepository: repo, recentTurnsLimit: 1 });
    const pythonClient = {
      summarizeConversation: vi.fn().mockResolvedValueOnce({ summaryText: "New summary." }),
    } as unknown as PythonAiClient;
    const summaryService = new SummaryService({
      conversationRepository: repo,
      memoryService,
      pythonAiClient: pythonClient,
    });

    const userId = crypto.randomUUID();
    const requestId = crypto.randomUUID();
    const conv = makeConversation({ userId, activeRequestId: requestId });
    const pairs = [makeTurnPair(conv.id, 1, 2), makeTurnPair(conv.id, 3, 4)];

    mocks.findByIdForUser.mockResolvedValueOnce(conv);
    mocks.listMessagesAfterSequence.mockResolvedValueOnce(
      pairs.flatMap((p) => [p.user, p.assistant])
    );
    mocks.updateSummaryIfFenced.mockRejectedValueOnce(new ConversationLockLostError());

    await expect(
      summaryService.generateAndPersistSummary({
        conversationId: conv.id,
        userId,
        requestId,
      })
    ).rejects.toBeInstanceOf(ConversationLockLostError);
    expect(mocks.updateSummaryIfFenced).toHaveBeenCalledTimes(1);
  });

  it("does not invoke persistence when Python fails or returns invalid summary, and propagates DB errors", async () => {
    const { repo, mocks } = createMockRepo();
    const memoryService = new MemoryService({ conversationRepository: repo, recentTurnsLimit: 1 });
    const userId = crypto.randomUUID();
    const requestId = crypto.randomUUID();
    const conv = makeConversation({ userId, activeRequestId: requestId });
    const pairs = [makeTurnPair(conv.id, 1, 2), makeTurnPair(conv.id, 3, 4)];
    const allMsgs = pairs.flatMap((p) => [p.user, p.assistant]);

    // Python error
    const failingPython = {
      summarizeConversation: vi
        .fn()
        .mockRejectedValueOnce(new PythonAiClientError("Python unavailable", 502)),
    } as unknown as PythonAiClient;
    const svcFail = new SummaryService({
      conversationRepository: repo,
      memoryService,
      pythonAiClient: failingPython,
    });
    mocks.findByIdForUser.mockResolvedValueOnce(conv);
    mocks.listMessagesAfterSequence.mockResolvedValueOnce(allMsgs);

    await expect(
      svcFail.generateAndPersistSummary({ conversationId: conv.id, userId, requestId })
    ).rejects.toBeInstanceOf(PythonAiClientError);
    expect(mocks.updateSummaryIfFenced).not.toHaveBeenCalled();

    // Invalid empty summary returned by mock client
    const blankPython = {
      summarizeConversation: vi.fn().mockResolvedValueOnce({ summaryText: "   " }),
    } as unknown as PythonAiClient;
    const svcBlank = new SummaryService({
      conversationRepository: repo,
      memoryService,
      pythonAiClient: blankPython,
    });
    mocks.findByIdForUser.mockResolvedValueOnce(conv);
    mocks.listMessagesAfterSequence.mockResolvedValueOnce(allMsgs);

    await expect(
      svcBlank.generateAndPersistSummary({ conversationId: conv.id, userId, requestId })
    ).rejects.toMatchObject({ statusCode: 502, code: "PYTHON_AI_INVALID_RESPONSE" });
    expect(mocks.updateSummaryIfFenced).not.toHaveBeenCalled();

    // DB persistence error propagated
    const okPython = {
      summarizeConversation: vi.fn().mockResolvedValueOnce({ summaryText: "Valid summary." }),
    } as unknown as PythonAiClient;
    const svcDbErr = new SummaryService({
      conversationRepository: repo,
      memoryService,
      pythonAiClient: okPython,
    });
    const dbErr = new Error("PostgreSQL connection lost");
    mocks.findByIdForUser.mockResolvedValueOnce(conv);
    mocks.listMessagesAfterSequence.mockResolvedValueOnce(allMsgs);
    mocks.updateSummaryIfFenced.mockRejectedValueOnce(dbErr);

    await expect(
      svcDbErr.generateAndPersistSummary({ conversationId: conv.id, userId, requestId })
    ).rejects.toBe(dbErr);
  });
});
