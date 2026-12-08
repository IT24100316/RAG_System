import crypto from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { PythonAiClient } from "../src/lib/pythonAiClient.js";
import {
  ConversationLockLostError,
  ConversationNotFoundError,
  MESSAGE_ROLES,
  TURN_STATUSES,
  type ConversationRecord,
  type ConversationRepository,
  type MessageRecord,
  type UpdateFencedSummaryInput,
} from "../src/modules/conversations/conversation.types.js";
import { MemoryService } from "../src/modules/conversations/memory.service.js";
import { SummaryService } from "../src/modules/conversations/summary.service.js";

/**
 * Stateful in-memory ConversationRepository that faithfully enforces
 * sequence ordering, watermark resolution, and activeRequestId fencing
 * for cross-component Node orchestration tests (SummaryService -> MemoryService -> PythonAiClient -> Repository).
 */
class InMemoryFencedConversationRepository {
  public readonly conversations = new Map<string, ConversationRecord>();
  public readonly messages: MessageRecord[] = [];
  public updateSummaryCallCount = 0;

  seedConversation(conv: ConversationRecord) {
    this.conversations.set(conv.id, { ...conv });
  }

  seedMessage(msg: MessageRecord) {
    this.messages.push({ ...msg });
  }

  async findByIdForUser(
    conversationId: string,
    userId: string
  ): Promise<ConversationRecord | null> {
    const conv = this.conversations.get(conversationId);
    if (!conv || conv.userId !== userId) {
      return null;
    }
    return { ...conv };
  }

  async findMessageByIdForConversation(
    messageId: string,
    conversationId: string,
    userId: string
  ): Promise<MessageRecord | null> {
    const conv = await this.findByIdForUser(conversationId, userId);
    if (!conv) {
      return null;
    }
    const found = this.messages.find(
      (m) => m.id === messageId && m.conversationId === conversationId
    );
    return found ? { ...found } : null;
  }

  async listMessagesAfterSequence(
    conversationId: string,
    userId: string,
    afterSequenceNumber: number
  ): Promise<MessageRecord[] | null> {
    const conv = await this.findByIdForUser(conversationId, userId);
    if (!conv) {
      return null;
    }
    return this.messages
      .filter(
        (m) =>
          m.conversationId === conversationId &&
          m.sequenceNumber > afterSequenceNumber
      )
      .sort((a, b) => a.sequenceNumber - b.sequenceNumber)
      .map((m) => ({ ...m }));
  }

  async updateSummaryIfFenced(
    input: UpdateFencedSummaryInput
  ): Promise<ConversationRecord> {
    this.updateSummaryCallCount += 1;
    const conv = this.conversations.get(input.conversationId);
    if (!conv || conv.userId !== input.userId) {
      throw new ConversationNotFoundError();
    }
    if (conv.activeRequestId !== input.requestId) {
      throw new ConversationLockLostError();
    }
    const watermarkMsg = this.messages.find(
      (m) =>
        m.id === input.summarizedUntilMessageId &&
        m.conversationId === input.conversationId
    );
    if (!watermarkMsg) {
      throw new Error("Summary watermark message does not belong to conversation.");
    }

    const updated: ConversationRecord = {
      ...conv,
      summaryText: input.summaryText,
      summarizedUntilMessageId: input.summarizedUntilMessageId,
      updatedAt: new Date(),
    };
    this.conversations.set(conv.id, updated);
    return { ...updated };
  }
}

function seedTurn(
  repo: InMemoryFencedConversationRepository,
  conversationId: string,
  userSeq: number,
  assistantSeq: number,
  turnStatus: (typeof TURN_STATUSES)[keyof typeof TURN_STATUSES] = TURN_STATUSES.COMPLETED
) {
  const reqId = crypto.randomUUID();
  const userMsg: MessageRecord = {
    id: crypto.randomUUID(),
    conversationId,
    role: MESSAGE_ROLES.USER,
    content: `User ${userSeq}`,
    citationsJson: null,
    status: turnStatus,
    sequenceNumber: userSeq,
    turnStatus,
    requestId: reqId,
    replyToMessageId: null,
    createdAt: new Date(),
  };
  const assistantMsg: MessageRecord = {
    id: crypto.randomUUID(),
    conversationId,
    role: MESSAGE_ROLES.ASSISTANT,
    content: `Assistant ${assistantSeq}`,
    citationsJson: null,
    status: turnStatus,
    sequenceNumber: assistantSeq,
    turnStatus,
    requestId: reqId,
    replyToMessageId: userMsg.id,
    createdAt: new Date(),
  };
  repo.seedMessage(userMsg);
  repo.seedMessage(assistantMsg);
  return { userMsg, assistantMsg };
}

describe("Summary orchestration integration (SummaryService -> MemoryService -> PythonAiClient -> Repository)", () => {
  it("orchestrates turn selection, snake_case HTTP call without DB IDs, atomic fenced persistence, and post-summary buildContext", async () => {
    const repo = new InMemoryFencedConversationRepository();
    const userId = crypto.randomUUID();
    const convId = crypto.randomUUID();
    const claimId = crypto.randomUUID();
    const now = new Date("2026-12-08T08:50:00.000Z");

    repo.seedConversation({
      id: convId,
      userId,
      title: "Orchestration",
      summaryText: "Initial summary.",
      summarizedUntilMessageId: null,
      activeRequestId: claimId,
      processingHeartbeatAt: now,
      createdAt: now,
      updatedAt: now,
    });

    // 4 complete turns (limit=2 -> turns 1 & 2 summarized, turns 3 & 4 preserved)
    const t1 = seedTurn(repo, convId, 1, 2);
    const t2 = seedTurn(repo, convId, 3, 4);
    seedTurn(repo, convId, 5, 6);
    seedTurn(repo, convId, 7, 8);
    // Plus a failed turn that must be ignored
    seedTurn(repo, convId, 9, 10, TURN_STATUSES.FAILED);

    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => {
      return new Response(
        JSON.stringify({ summary_text: "Merged summary covering turns 1-2." }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });

    const pythonClient = new PythonAiClient({
      baseUrl: "http://127.0.0.1:8001",
      internalApiKey: "internal-test-key",
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const memoryService = new MemoryService({
      conversationRepository: repo as unknown as ConversationRepository,
      recentTurnsLimit: 2,
    });
    const summaryService = new SummaryService({
      conversationRepository: repo as unknown as ConversationRepository,
      memoryService,
      pythonAiClient: pythonClient,
    });

    const result = await summaryService.generateAndPersistSummary({
      conversationId: convId,
      userId,
      requestId: claimId,
    });

    expect(result).toEqual({
      status: "updated",
      conversationId: convId,
      summaryText: "Merged summary covering turns 1-2.",
      summarizedUntilMessageId: t2.assistantMsg.id,
      summarizedTurnsCount: 2,
      recentTurnsCount: 2,
    });

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:8001/internal/memory/summarize");
    const wireBody = JSON.parse(init.body as string);
    expect(wireBody).toEqual({
      previous_summary: "Initial summary.",
      turns: [
        { user_content: t1.userMsg.content, assistant_content: t1.assistantMsg.content },
        { user_content: t2.userMsg.content, assistant_content: t2.assistantMsg.content },
      ],
    });
    expect(JSON.stringify(wireBody)).not.toContain(convId);
    expect(JSON.stringify(wireBody)).not.toContain(userId);
    expect(JSON.stringify(wireBody)).not.toContain(claimId);
    expect(JSON.stringify(wireBody)).not.toContain(t2.assistantMsg.id);

    // Subsequent buildContext() sees updated summary + only turns 3 & 4
    const ctxAfter = await memoryService.buildContext({ conversationId: convId, userId });
    expect(ctxAfter.summaryText).toBe("Merged summary covering turns 1-2.");
    expect(ctxAfter.summarizedUntilMessageId).toBe(t2.assistantMsg.id);
    expect(ctxAfter.recentTurns.map((t) => t.userSequenceNumber)).toEqual([5, 7]);
  });

  it("rejects stale request with ConversationLockLostError without overwriting newer summary when claim is superseded mid-flight", async () => {
    const repo = new InMemoryFencedConversationRepository();
    const userId = crypto.randomUUID();
    const convId = crypto.randomUUID();
    const staleClaimId = crypto.randomUUID();
    const newerClaimId = crypto.randomUUID();
    const now = new Date("2026-12-08T08:50:00.000Z");

    repo.seedConversation({
      id: convId,
      userId,
      title: "Race",
      summaryText: "Newer committed summary.",
      summarizedUntilMessageId: null,
      activeRequestId: staleClaimId,
      processingHeartbeatAt: now,
      createdAt: now,
      updatedAt: now,
    });
    seedTurn(repo, convId, 1, 2);
    seedTurn(repo, convId, 3, 4);

    // Simulate claim takeover by Request B while Request A's Python HTTP call is in flight
    const fetchMock = vi.fn(async () => {
      const current = repo.conversations.get(convId)!;
      repo.conversations.set(convId, {
        ...current,
        activeRequestId: newerClaimId,
      });
      return new Response(JSON.stringify({ summary_text: "Stale summary from A" }), {
        status: 200,
      });
    });

    const pythonClient = new PythonAiClient({
      baseUrl: "http://127.0.0.1:8001",
      internalApiKey: "internal-test-key",
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const memoryService = new MemoryService({
      conversationRepository: repo as unknown as ConversationRepository,
      recentTurnsLimit: 1,
    });
    const summaryService = new SummaryService({
      conversationRepository: repo as unknown as ConversationRepository,
      memoryService,
      pythonAiClient: pythonClient,
    });

    await expect(
      summaryService.generateAndPersistSummary({
        conversationId: convId,
        userId,
        requestId: staleClaimId,
      })
    ).rejects.toBeInstanceOf(ConversationLockLostError);

    // Only one persistence attempt (no stale retry), and newer summary/claim preserved
    expect(repo.updateSummaryCallCount).toBe(1);
    const savedConv = repo.conversations.get(convId)!;
    expect(savedConv.summaryText).toBe("Newer committed summary.");
    expect(savedConv.activeRequestId).toBe(newerClaimId);
  });

  it("skips Python and persistence when <= recentTurnsLimit and propagates Python/DB errors safely", async () => {
    const repo = new InMemoryFencedConversationRepository();
    const userId = crypto.randomUUID();
    const convId = crypto.randomUUID();
    const claimId = crypto.randomUUID();
    const now = new Date();

    repo.seedConversation({
      id: convId,
      userId,
      title: "Skip & Errors",
      summaryText: null,
      summarizedUntilMessageId: null,
      activeRequestId: claimId,
      processingHeartbeatAt: now,
      createdAt: now,
      updatedAt: now,
    });
    seedTurn(repo, convId, 1, 2);

    const fetchMock = vi.fn();
    const pythonClient = new PythonAiClient({
      baseUrl: "http://127.0.0.1:8001",
      internalApiKey: "internal-test-key",
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const memoryService = new MemoryService({
      conversationRepository: repo as unknown as ConversationRepository,
      recentTurnsLimit: 2,
    });
    const summaryService = new SummaryService({
      conversationRepository: repo as unknown as ConversationRepository,
      memoryService,
      pythonAiClient: pythonClient,
    });

    const skipped = await summaryService.generateAndPersistSummary({
      conversationId: convId,
      userId,
      requestId: claimId,
    });
    expect(skipped.status).toBe("skipped");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(repo.updateSummaryCallCount).toBe(0);

    // Add 2 more turns (now 3 turns > limit 2) and test malformed Python response
    seedTurn(repo, convId, 3, 4);
    seedTurn(repo, convId, 5, 6);
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ summary_text: "   " }), { status: 200 })
    );
    await expect(
      summaryService.generateAndPersistSummary({
        conversationId: convId,
        userId,
        requestId: claimId,
      })
    ).rejects.toMatchObject({ statusCode: 502, code: "PYTHON_AI_INVALID_RESPONSE" });
    expect(repo.updateSummaryCallCount).toBe(0);

    // Test Python HTTP 503 failure
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ detail: "LLM down" }), { status: 503 })
    );
    await expect(
      summaryService.generateAndPersistSummary({
        conversationId: convId,
        userId,
        requestId: claimId,
      })
    ).rejects.toMatchObject({ statusCode: 502, code: "PYTHON_AI_HTTP_ERROR" });
    expect(repo.updateSummaryCallCount).toBe(0);
  });
});
