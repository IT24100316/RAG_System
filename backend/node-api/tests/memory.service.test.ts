import crypto from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetEnvCache } from "../src/config/env.js";
import { AppError } from "../src/middleware/errorHandler.js";
import {
  MESSAGE_ROLES,
  TURN_STATUSES,
  type ConversationRecord,
  type ConversationRepository,
  type MessageRecord,
} from "../src/modules/conversations/conversation.types.js";
import { MemoryService } from "../src/modules/conversations/memory.service.js";

function makeConversation(
  overrides: Partial<ConversationRecord> = {}
): ConversationRecord {
  const now = new Date("2026-12-08T07:30:00.000Z");
  return {
    id: crypto.randomUUID(),
    userId: crypto.randomUUID(),
    title: "Memory Test",
    summaryText: null,
    summarizedUntilMessageId: null,
    activeRequestId: null,
    processingHeartbeatAt: null,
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
    content: "Message content",
    citationsJson: null,
    status: "completed",
    sequenceNumber: 1,
    turnStatus: TURN_STATUSES.COMPLETED,
    requestId: crypto.randomUUID(),
    replyToMessageId: null,
    createdAt: new Date("2026-12-08T07:30:00.000Z"),
    ...overrides,
  };
}

function makeTurnPair(
  conversationId: string,
  userSeq: number,
  assistantSeq: number,
  userContent = `User ${userSeq}`,
  assistantContent = `Assistant ${assistantSeq}`
): { user: MessageRecord; assistant: MessageRecord } {
  const requestId = crypto.randomUUID();
  const user = makeMessage({
    conversationId,
    role: MESSAGE_ROLES.USER,
    content: userContent,
    sequenceNumber: userSeq,
    turnStatus: TURN_STATUSES.COMPLETED,
    requestId,
  });
  const assistant = makeMessage({
    conversationId,
    role: MESSAGE_ROLES.ASSISTANT,
    content: assistantContent,
    sequenceNumber: assistantSeq,
    turnStatus: TURN_STATUSES.COMPLETED,
    requestId,
    replyToMessageId: user.id,
  });
  return { user, assistant };
}

function createMockRepo() {
  const mocks = {
    findByIdForUser: vi.fn(),
    findMessageByIdForConversation: vi.fn(),
    listMessagesAfterSequence: vi.fn(),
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
    updateSummaryIfFenced: vi.fn(),
    releaseConversationClaim: vi.fn(),
  } as unknown as ConversationRepository;

  return { repo, mocks };
}

describe("MemoryService.buildContext()", () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) {
        delete process.env[key];
      }
    }
    Object.assign(process.env, originalEnv);
    resetEnvCache();
  });

  it("handles null summary and null watermark (resolves afterSequenceNumber = 0)", async () => {
    const { repo, mocks } = createMockRepo();
    const service = new MemoryService({ conversationRepository: repo, recentTurnsLimit: 6 });
    const userId = crypto.randomUUID();
    const conv = makeConversation({ userId, summaryText: null, summarizedUntilMessageId: null });
    const turn1 = makeTurnPair(conv.id, 1, 2, "Hi", "Hello!");

    mocks.findByIdForUser.mockResolvedValueOnce(conv);
    mocks.listMessagesAfterSequence.mockResolvedValueOnce([turn1.user, turn1.assistant]);

    const ctx = await service.buildContext({ conversationId: conv.id, userId });

    expect(mocks.findMessageByIdForConversation).not.toHaveBeenCalled();
    expect(mocks.listMessagesAfterSequence).toHaveBeenCalledWith(conv.id, userId, 0);
    expect(ctx).toEqual({
      conversationId: conv.id,
      summaryText: null,
      summarizedUntilMessageId: null,
      recentTurns: [
        {
          userMessageId: turn1.user.id,
          userContent: "Hi",
          userSequenceNumber: 1,
          assistantMessageId: turn1.assistant.id,
          assistantContent: "Hello!",
          assistantSequenceNumber: 2,
        },
      ],
    });
  });

  it("resolves valid watermark and retrieves only messages after watermark sequence", async () => {
    const { repo, mocks } = createMockRepo();
    const service = new MemoryService({ conversationRepository: repo, recentTurnsLimit: 6 });
    const userId = crypto.randomUUID();
    const watermarkId = crypto.randomUUID();
    const conv = makeConversation({
      userId,
      summaryText: "Earlier summary text",
      summarizedUntilMessageId: watermarkId,
    });
    const watermarkMsg = makeMessage({
      id: watermarkId,
      conversationId: conv.id,
      role: MESSAGE_ROLES.ASSISTANT,
      sequenceNumber: 4,
    });
    const turn3 = makeTurnPair(conv.id, 5, 6);

    mocks.findByIdForUser.mockResolvedValueOnce(conv);
    mocks.findMessageByIdForConversation.mockResolvedValueOnce(watermarkMsg);
    mocks.listMessagesAfterSequence.mockResolvedValueOnce([turn3.user, turn3.assistant]);

    const ctx = await service.buildContext({ conversationId: conv.id, userId });

    expect(mocks.findMessageByIdForConversation).toHaveBeenCalledWith(watermarkId, conv.id, userId);
    expect(mocks.listMessagesAfterSequence).toHaveBeenCalledWith(conv.id, userId, 4);
    expect(ctx.summaryText).toBe("Earlier summary text");
    expect(ctx.summarizedUntilMessageId).toBe(watermarkId);
    expect(ctx.recentTurns).toHaveLength(1);
    expect(ctx.recentTurns[0].userSequenceNumber).toBe(5);
  });

  it("falls back to sequence 0 when watermark message is missing", async () => {
    const { repo, mocks } = createMockRepo();
    const service = new MemoryService({ conversationRepository: repo, recentTurnsLimit: 6 });
    const userId = crypto.randomUUID();
    const conv = makeConversation({
      userId,
      summaryText: "Summary",
      summarizedUntilMessageId: crypto.randomUUID(),
    });
    const turn1 = makeTurnPair(conv.id, 1, 2);

    mocks.findByIdForUser.mockResolvedValueOnce(conv);
    mocks.findMessageByIdForConversation.mockResolvedValueOnce(null);
    mocks.listMessagesAfterSequence.mockResolvedValueOnce([turn1.user, turn1.assistant]);

    const ctx = await service.buildContext({ conversationId: conv.id, userId });

    expect(mocks.listMessagesAfterSequence).toHaveBeenCalledWith(conv.id, userId, 0);
    expect(ctx.recentTurns).toHaveLength(1);
  });

  it("excludes processing, failed, orphan, missing-replyTo, invalid-role, cross-conversation, and out-of-order pairs", async () => {
    const { repo, mocks } = createMockRepo();
    const service = new MemoryService({ conversationRepository: repo, recentTurnsLimit: 6 });
    const userId = crypto.randomUUID();
    const conv = makeConversation({ userId });

    const validTurn = makeTurnPair(conv.id, 1, 2, "Valid Q", "Valid A");

    // Processing turn
    const procUser = makeMessage({
      conversationId: conv.id,
      role: MESSAGE_ROLES.USER,
      sequenceNumber: 3,
      turnStatus: TURN_STATUSES.PROCESSING,
    });
    const procAssistant = makeMessage({
      conversationId: conv.id,
      role: MESSAGE_ROLES.ASSISTANT,
      sequenceNumber: 4,
      turnStatus: TURN_STATUSES.PROCESSING,
      replyToMessageId: procUser.id,
    });

    // Failed turn
    const failedUser = makeMessage({
      conversationId: conv.id,
      role: MESSAGE_ROLES.USER,
      sequenceNumber: 5,
      turnStatus: TURN_STATUSES.FAILED,
    });
    const failedAssistant = makeMessage({
      conversationId: conv.id,
      role: MESSAGE_ROLES.ASSISTANT,
      sequenceNumber: 6,
      turnStatus: TURN_STATUSES.COMPLETED,
      replyToMessageId: failedUser.id,
    });

    // Orphan user
    const orphanUser = makeMessage({
      conversationId: conv.id,
      role: MESSAGE_ROLES.USER,
      sequenceNumber: 7,
      turnStatus: TURN_STATUSES.COMPLETED,
    });

    // Orphan assistant (replyToMessageId missing / null)
    const orphanAssistantNoReply = makeMessage({
      conversationId: conv.id,
      role: MESSAGE_ROLES.ASSISTANT,
      sequenceNumber: 8,
      turnStatus: TURN_STATUSES.COMPLETED,
      replyToMessageId: null,
    });
    const orphanAssistantUnknown = makeMessage({
      conversationId: conv.id,
      role: MESSAGE_ROLES.ASSISTANT,
      sequenceNumber: 9,
      turnStatus: TURN_STATUSES.COMPLETED,
      replyToMessageId: crypto.randomUUID(),
    });

    // Invalid role combination (user replying to user, assistant replying to assistant)
    const userReplyToUser = makeMessage({
      conversationId: conv.id,
      role: MESSAGE_ROLES.USER,
      sequenceNumber: 10,
      turnStatus: TURN_STATUSES.COMPLETED,
      replyToMessageId: validTurn.user.id,
    });
    const assistantReplyToAssistant = makeMessage({
      conversationId: conv.id,
      role: MESSAGE_ROLES.ASSISTANT,
      sequenceNumber: 11,
      turnStatus: TURN_STATUSES.COMPLETED,
      replyToMessageId: validTurn.assistant.id,
    });

    // Cross-conversation messages
    const otherConvId = crypto.randomUUID();
    const crossTurn = makeTurnPair(otherConvId, 12, 13);

    // Invalid sequence order (userSeq > assistantSeq)
    const reversedUser = makeMessage({
      conversationId: conv.id,
      role: MESSAGE_ROLES.USER,
      sequenceNumber: 15,
      turnStatus: TURN_STATUSES.COMPLETED,
    });
    const reversedAssistant = makeMessage({
      conversationId: conv.id,
      role: MESSAGE_ROLES.ASSISTANT,
      sequenceNumber: 14,
      turnStatus: TURN_STATUSES.COMPLETED,
      replyToMessageId: reversedUser.id,
    });

    mocks.findByIdForUser.mockResolvedValueOnce(conv);
    mocks.listMessagesAfterSequence.mockResolvedValueOnce([
      reversedAssistant,
      reversedUser,
      crossTurn.user,
      crossTurn.assistant,
      assistantReplyToAssistant,
      userReplyToUser,
      orphanAssistantUnknown,
      orphanAssistantNoReply,
      orphanUser,
      failedAssistant,
      failedUser,
      procAssistant,
      procUser,
      validTurn.assistant,
      validTurn.user,
    ]);

    const ctx = await service.buildContext({ conversationId: conv.id, userId });

    expect(ctx.recentTurns).toHaveLength(1);
    expect(ctx.recentTurns[0]).toEqual({
      userMessageId: validTurn.user.id,
      userContent: "Valid Q",
      userSequenceNumber: 1,
      assistantMessageId: validTurn.assistant.id,
      assistantContent: "Valid A",
      assistantSequenceNumber: 2,
    });
  });

  it("handles duplicate assistant replies deterministically by keeping the first valid reply by ascending sequence", async () => {
    const { repo, mocks } = createMockRepo();
    const service = new MemoryService({ conversationRepository: repo, recentTurnsLimit: 6 });
    const userId = crypto.randomUUID();
    const conv = makeConversation({ userId });

    const userMsg = makeMessage({
      conversationId: conv.id,
      role: MESSAGE_ROLES.USER,
      sequenceNumber: 1,
      turnStatus: TURN_STATUSES.COMPLETED,
    });
    const firstReply = makeMessage({
      conversationId: conv.id,
      role: MESSAGE_ROLES.ASSISTANT,
      content: "First Reply",
      sequenceNumber: 2,
      turnStatus: TURN_STATUSES.COMPLETED,
      replyToMessageId: userMsg.id,
    });
    const duplicateReply = makeMessage({
      conversationId: conv.id,
      role: MESSAGE_ROLES.ASSISTANT,
      content: "Duplicate Reply",
      sequenceNumber: 3,
      turnStatus: TURN_STATUSES.COMPLETED,
      replyToMessageId: userMsg.id,
    });

    mocks.findByIdForUser.mockResolvedValueOnce(conv);
    mocks.listMessagesAfterSequence.mockResolvedValueOnce([
      duplicateReply,
      userMsg,
      firstReply,
    ]);

    const ctx = await service.buildContext({ conversationId: conv.id, userId });

    expect(ctx.recentTurns).toHaveLength(1);
    expect(ctx.recentTurns[0].assistantMessageId).toBe(firstReply.id);
    expect(ctx.recentTurns[0].assistantContent).toBe("First Reply");
  });

  it("returns exchanges in ascending user sequence order and keeps only the latest N exchanges", async () => {
    const { repo, mocks } = createMockRepo();
    const service = new MemoryService({ conversationRepository: repo, recentTurnsLimit: 2 });
    const userId = crypto.randomUUID();
    const conv = makeConversation({ userId });

    const t1 = makeTurnPair(conv.id, 1, 2);
    const t2 = makeTurnPair(conv.id, 3, 4);
    const t3 = makeTurnPair(conv.id, 5, 6);

    mocks.findByIdForUser.mockResolvedValueOnce(conv);
    mocks.listMessagesAfterSequence.mockResolvedValueOnce([
      t3.assistant,
      t1.user,
      t2.assistant,
      t3.user,
      t1.assistant,
      t2.user,
    ]);

    const ctx = await service.buildContext({ conversationId: conv.id, userId });

    expect(ctx.recentTurns).toHaveLength(2);
    expect(ctx.recentTurns.map((t) => t.userSequenceNumber)).toEqual([3, 5]);
  });

  it("uses MEMORY_RECENT_TURNS_LIMIT from getEnv() (default 6) when no override is provided", async () => {
    Object.assign(process.env, {
      NODE_ENV: "test",
      PORT: "8000",
      DATABASE_URL: "postgresql://user:pass@localhost:5432/rag_test",
      PYTHON_AI_BASE_URL: "http://127.0.0.1:8001",
      INTERNAL_API_KEY: "test-internal-api-key",
      FRONTEND_ORIGIN: "http://localhost:5173",
      JWT_SECRET_KEY: "test-jwt-secret-key-at-least-32-bytes-long",
      JWT_ALGORITHM: "HS256",
      ACCESS_TOKEN_EXPIRE_MINUTES: "60",
    });
    delete process.env.MEMORY_RECENT_TURNS_LIMIT;
    resetEnvCache();

    const { repo, mocks } = createMockRepo();
    const service = new MemoryService({ conversationRepository: repo });
    const userId = crypto.randomUUID();
    const conv = makeConversation({ userId });

    const messages: MessageRecord[] = [];
    for (let i = 0; i < 8; i++) {
      const pair = makeTurnPair(conv.id, i * 2 + 1, i * 2 + 2);
      messages.push(pair.user, pair.assistant);
    }

    mocks.findByIdForUser.mockResolvedValueOnce(conv);
    mocks.listMessagesAfterSequence.mockResolvedValueOnce(messages);

    const ctx = await service.buildContext({ conversationId: conv.id, userId });

    expect(ctx.recentTurns).toHaveLength(6);
    expect(ctx.recentTurns[0].userSequenceNumber).toBe(5);
    expect(ctx.recentTurns[5].userSequenceNumber).toBe(15);
  });

  it("returns empty recentTurns when conversation has no valid exchanges", async () => {
    const { repo, mocks } = createMockRepo();
    const service = new MemoryService({ conversationRepository: repo, recentTurnsLimit: 6 });
    const userId = crypto.randomUUID();
    const conv = makeConversation({ userId });

    mocks.findByIdForUser.mockResolvedValueOnce(conv);
    mocks.listMessagesAfterSequence.mockResolvedValueOnce([]);

    const ctx = await service.buildContext({ conversationId: conv.id, userId });
    expect(ctx.recentTurns).toEqual([]);
  });

  it("enforces 401, 422, 404, and propagates repository errors", async () => {
    const { repo, mocks } = createMockRepo();
    const service = new MemoryService({ conversationRepository: repo, recentTurnsLimit: 6 });
    const userId = crypto.randomUUID();
    const convId = crypto.randomUUID();

    await expect(
      service.buildContext({ conversationId: convId, userId: "bad-user" })
    ).rejects.toMatchObject({ name: "AppError", statusCode: 401 });

    await expect(
      service.buildContext({ conversationId: "bad-conv", userId })
    ).rejects.toMatchObject({ name: "AppError", statusCode: 422 });

    mocks.findByIdForUser.mockResolvedValueOnce(null);
    await expect(
      service.buildContext({ conversationId: convId, userId })
    ).rejects.toBeInstanceOf(AppError);

    mocks.findByIdForUser.mockResolvedValueOnce(null);
    await expect(
      service.buildContext({ conversationId: convId, userId })
    ).rejects.toMatchObject({ statusCode: 404, message: "Conversation not found." });

    const dbErr = new Error("DB error");
    mocks.findByIdForUser.mockRejectedValueOnce(dbErr);
    await expect(
      service.buildContext({ conversationId: convId, userId })
    ).rejects.toBe(dbErr);
  });
});

describe("MemoryService.getSummarizableTurns()", () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) {
        delete process.env[key];
      }
    }
    Object.assign(process.env, originalEnv);
    resetEnvCache();
  });

  it("returns empty turnsToSummarize and null watermark when no eligible turns or <= limit (6) exist", async () => {
    const { repo, mocks } = createMockRepo();
    const service = new MemoryService({ conversationRepository: repo });
    const userId = crypto.randomUUID();
    const conv = makeConversation({ userId, summaryText: "Existing summary." });

    // 0 turns
    mocks.findByIdForUser.mockResolvedValueOnce(conv);
    mocks.listMessagesAfterSequence.mockResolvedValueOnce([]);
    const emptyRes = await service.getSummarizableTurns({
      conversationId: conv.id,
      userId,
    });
    expect(emptyRes).toEqual({
      conversationId: conv.id,
      previousSummary: "Existing summary.",
      turnsToSummarize: [],
      targetWatermarkMessageId: null,
      recentTurnsCount: 0,
    });

    // Exactly 6 complete turns (default limit = 6)
    const sixTurnMsgs: MessageRecord[] = [];
    for (let i = 0; i < 6; i++) {
      const pair = makeTurnPair(conv.id, i * 2 + 1, i * 2 + 2);
      sixTurnMsgs.push(pair.user, pair.assistant);
    }
    mocks.findByIdForUser.mockResolvedValueOnce(conv);
    mocks.listMessagesAfterSequence.mockResolvedValueOnce(sixTurnMsgs);

    const sixRes = await service.getSummarizableTurns({
      conversationId: conv.id,
      userId,
    });
    expect(sixRes).toEqual({
      conversationId: conv.id,
      previousSummary: "Existing summary.",
      turnsToSummarize: [],
      targetWatermarkMessageId: null,
      recentTurnsCount: 6,
    });
  });

  it("selects oldest 1 turn for 7 turns and oldest 4 turns for 10 turns while preserving latest 6", async () => {
    const { repo, mocks } = createMockRepo();
    const service = new MemoryService({ conversationRepository: repo, recentTurnsLimit: 6 });
    const userId = crypto.randomUUID();
    const conv = makeConversation({ userId, summaryText: "Prior summary." });

    const sevenPairs = Array.from({ length: 7 }, (_, i) =>
      makeTurnPair(conv.id, i * 2 + 1, i * 2 + 2)
    );
    mocks.findByIdForUser.mockResolvedValueOnce(conv);
    mocks.listMessagesAfterSequence.mockResolvedValueOnce(
      sevenPairs.flatMap((p) => [p.user, p.assistant])
    );

    const res7 = await service.getSummarizableTurns({
      conversationId: conv.id,
      userId,
    });
    expect(res7.turnsToSummarize).toHaveLength(1);
    expect(res7.turnsToSummarize[0].userMessageId).toBe(sevenPairs[0].user.id);
    expect(res7.targetWatermarkMessageId).toBe(sevenPairs[0].assistant.id);
    expect(res7.recentTurnsCount).toBe(6);
    expect(res7.previousSummary).toBe("Prior summary.");

    const tenPairs = Array.from({ length: 10 }, (_, i) =>
      makeTurnPair(conv.id, i * 2 + 1, i * 2 + 2)
    );
    mocks.findByIdForUser.mockResolvedValueOnce(conv);
    mocks.listMessagesAfterSequence.mockResolvedValueOnce(
      tenPairs.flatMap((p) => [p.user, p.assistant])
    );

    const res10 = await service.getSummarizableTurns({
      conversationId: conv.id,
      userId,
    });
    expect(res10.turnsToSummarize).toHaveLength(4);
    expect(res10.turnsToSummarize.map((t) => t.userSequenceNumber)).toEqual([1, 3, 5, 7]);
    expect(res10.targetWatermarkMessageId).toBe(tenPairs[3].assistant.id);
    expect(res10.recentTurnsCount).toBe(6);

    // Messages after the new target watermark remain retrievable by buildContext()
    const postWatermarkMsgs = tenPairs.slice(4).flatMap((p) => [p.user, p.assistant]);
    const updatedConv = makeConversation({
      id: conv.id,
      userId,
      summaryText: "Updated summary",
      summarizedUntilMessageId: res10.targetWatermarkMessageId,
    });
    mocks.findByIdForUser.mockResolvedValueOnce(updatedConv);
    mocks.findMessageByIdForConversation.mockResolvedValueOnce(tenPairs[3].assistant);
    mocks.listMessagesAfterSequence.mockResolvedValueOnce(postWatermarkMsgs);

    const ctxAfter = await service.buildContext({
      conversationId: conv.id,
      userId,
    });
    expect(mocks.listMessagesAfterSequence).toHaveBeenLastCalledWith(
      conv.id,
      userId,
      tenPairs[3].assistant.sequenceNumber
    );
    expect(ctxAfter.recentTurns).toHaveLength(6);
    expect(ctxAfter.recentTurns.map((t) => t.userSequenceNumber)).toEqual([9, 11, 13, 15, 17, 19]);
  });

  it("excludes incomplete, failed, processing, orphan, cross-conversation, invalid-role, and duplicate pairings and respects existing watermark", async () => {
    const { repo, mocks } = createMockRepo();
    const service = new MemoryService({ conversationRepository: repo, recentTurnsLimit: 2 });
    const userId = crypto.randomUUID();
    const existingWatermarkId = crypto.randomUUID();
    const conv = makeConversation({
      userId,
      summaryText: "Older summary.",
      summarizedUntilMessageId: existingWatermarkId,
    });
    const watermarkMsg = makeMessage({
      id: existingWatermarkId,
      conversationId: conv.id,
      role: MESSAGE_ROLES.ASSISTANT,
      sequenceNumber: 10,
    });

    const t1 = makeTurnPair(conv.id, 11, 12);
    const t2 = makeTurnPair(conv.id, 13, 14);
    const t3 = makeTurnPair(conv.id, 15, 16);

    const procUser = makeMessage({
      conversationId: conv.id,
      role: MESSAGE_ROLES.USER,
      sequenceNumber: 17,
      turnStatus: TURN_STATUSES.PROCESSING,
    });
    const procAssistant = makeMessage({
      conversationId: conv.id,
      role: MESSAGE_ROLES.ASSISTANT,
      sequenceNumber: 18,
      turnStatus: TURN_STATUSES.PROCESSING,
      replyToMessageId: procUser.id,
    });
    const failedUser = makeMessage({
      conversationId: conv.id,
      role: MESSAGE_ROLES.USER,
      sequenceNumber: 19,
      turnStatus: TURN_STATUSES.FAILED,
    });
    const failedAssistant = makeMessage({
      conversationId: conv.id,
      role: MESSAGE_ROLES.ASSISTANT,
      sequenceNumber: 20,
      turnStatus: TURN_STATUSES.FAILED,
      replyToMessageId: failedUser.id,
    });
    const orphanAssistant = makeMessage({
      conversationId: conv.id,
      role: MESSAGE_ROLES.ASSISTANT,
      sequenceNumber: 21,
      turnStatus: TURN_STATUSES.COMPLETED,
      replyToMessageId: null,
    });
    const orphanUser = makeMessage({
      conversationId: conv.id,
      role: MESSAGE_ROLES.USER,
      sequenceNumber: 22,
      turnStatus: TURN_STATUSES.COMPLETED,
    });
    const crossTurn = makeTurnPair(crypto.randomUUID(), 23, 24);
    const invalidRole = makeMessage({
      conversationId: conv.id,
      role: MESSAGE_ROLES.USER,
      sequenceNumber: 25,
      turnStatus: TURN_STATUSES.COMPLETED,
      replyToMessageId: t1.user.id,
    });
    const dupAssistant = makeMessage({
      conversationId: conv.id,
      role: MESSAGE_ROLES.ASSISTANT,
      sequenceNumber: 26,
      turnStatus: TURN_STATUSES.COMPLETED,
      replyToMessageId: t1.user.id,
    });

    mocks.findByIdForUser.mockResolvedValueOnce(conv);
    mocks.findMessageByIdForConversation.mockResolvedValueOnce(watermarkMsg);
    mocks.listMessagesAfterSequence.mockResolvedValueOnce([
      t1.user,
      t1.assistant,
      t2.user,
      t2.assistant,
      t3.user,
      t3.assistant,
      procUser,
      procAssistant,
      failedUser,
      failedAssistant,
      orphanAssistant,
      orphanUser,
      crossTurn.user,
      crossTurn.assistant,
      invalidRole,
      dupAssistant,
    ]);

    const res = await service.getSummarizableTurns({
      conversationId: conv.id,
      userId,
    });

    expect(mocks.listMessagesAfterSequence).toHaveBeenCalledWith(conv.id, userId, 10);
    // Only 3 valid turns (t1, t2, t3) with limit=2 -> only t1 is summarizable
    expect(res.turnsToSummarize).toHaveLength(1);
    expect(res.turnsToSummarize[0].userMessageId).toBe(t1.user.id);
    expect(res.turnsToSummarize[0].assistantMessageId).toBe(t1.assistant.id);
    expect(res.targetWatermarkMessageId).toBe(t1.assistant.id);
    expect(res.recentTurnsCount).toBe(2);
  });
});
