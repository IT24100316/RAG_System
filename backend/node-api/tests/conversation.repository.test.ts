import crypto from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { PrismaConversationRepository } from "../src/modules/conversations/conversation.repository.js";
import {
  ConversationConflictError,
  ConversationLockLostError,
  ConversationNotFoundError,
  InvalidReplyReferenceError,
  MESSAGE_ROLES,
  SequenceAllocationConflictError,
  TURN_STATUSES,
  type ConversationRecord,
  type MessageRecord,
} from "../src/modules/conversations/conversation.types.js";

function makeConversation(overrides: Partial<ConversationRecord> = {}): ConversationRecord {
  const now = new Date("2026-12-08T06:00:00.000Z");
  return {
    id: crypto.randomUUID(),
    userId: crypto.randomUUID(),
    title: "New Conversation",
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
    content: "Hello",
    citationsJson: null,
    status: "completed",
    sequenceNumber: 1,
    turnStatus: TURN_STATUSES.COMPLETED,
    requestId: null,
    replyToMessageId: null,
    createdAt: new Date("2026-12-08T06:00:00.000Z"),
    ...overrides,
  };
}

function createMockPrisma() {
  const txMock = {
    conversation: {
      findFirst: vi.fn(),
      update: vi.fn(),
    },
    message: {
      create: vi.fn(),
      findFirst: vi.fn(),
    },
    $queryRaw: vi.fn(),
    $executeRaw: vi.fn(),
  };

  const prismaMock = {
    conversation: {
      create: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      count: vi.fn(),
      deleteMany: vi.fn(),
      update: vi.fn(),
    },
    message: {
      findMany: vi.fn(),
      findFirst: vi.fn(),
      aggregate: vi.fn(),
    },
    $executeRaw: vi.fn(),
    $transaction: vi.fn(async (callback: (tx: typeof txMock) => Promise<unknown>) => callback(txMock)),
  };

  return {
    prisma: prismaMock as unknown as PrismaClient,
    prismaMock,
    txMock,
  };
}

describe("PrismaConversationRepository", () => {
  describe("createConversation", () => {
    it("creates a conversation with trimmed title or default title", async () => {
      const { prisma, prismaMock } = createMockPrisma();
      const repo = new PrismaConversationRepository(prisma);
      const userId = crypto.randomUUID();
      const created = makeConversation({ userId, title: "RAG Research" });
      prismaMock.conversation.create.mockResolvedValueOnce(created);

      const result = await repo.createConversation({ userId, title: "  RAG Research  " });

      expect(result).toEqual(created);
      expect(prismaMock.conversation.create).toHaveBeenCalledWith({
        data: {
          userId,
          title: "RAG Research",
        },
      });

      const defaultCreated = makeConversation({ userId, title: "New Conversation" });
      prismaMock.conversation.create.mockResolvedValueOnce(defaultCreated);

      await repo.createConversation({ userId, title: "   " });

      expect(prismaMock.conversation.create).toHaveBeenLastCalledWith({
        data: {
          userId,
          title: "New Conversation",
        },
      });
    });

    it("truncates titles exceeding 255 characters", async () => {
      const { prisma, prismaMock } = createMockPrisma();
      const repo = new PrismaConversationRepository(prisma);
      const userId = crypto.randomUUID();
      const longTitle = "A".repeat(300);
      const expectedTitle = "A".repeat(255);
      prismaMock.conversation.create.mockResolvedValueOnce(
        makeConversation({ userId, title: expectedTitle })
      );

      await repo.createConversation({ userId, title: longTitle });

      expect(prismaMock.conversation.create).toHaveBeenCalledWith({
        data: {
          userId,
          title: expectedTitle,
        },
      });
    });

    it("rejects an invalid userId UUID", async () => {
      const { prisma, prismaMock } = createMockPrisma();
      const repo = new PrismaConversationRepository(prisma);

      await expect(repo.createConversation({ userId: "not-a-uuid" })).rejects.toThrow(
        "Invalid userId UUID."
      );
      expect(prismaMock.conversation.create).not.toHaveBeenCalled();
    });
  });

  describe("findByIdForUser and getMetadataForUser", () => {
    it("returns owned conversation and returns null for missing, unowned, or invalid UUIDs", async () => {
      const { prisma, prismaMock } = createMockPrisma();
      const repo = new PrismaConversationRepository(prisma);
      const userId = crypto.randomUUID();
      const conversation = makeConversation({ userId });

      prismaMock.conversation.findFirst.mockResolvedValueOnce(conversation);
      expect(await repo.findByIdForUser(conversation.id, userId)).toEqual(conversation);
      expect(prismaMock.conversation.findFirst).toHaveBeenCalledWith({
        where: { id: conversation.id, userId },
      });

      prismaMock.conversation.findFirst.mockResolvedValueOnce(null);
      expect(await repo.getMetadataForUser(conversation.id, crypto.randomUUID())).toBeNull();

      expect(await repo.findByIdForUser("bad-id", userId)).toBeNull();
      expect(await repo.findByIdForUser(conversation.id, "bad-user")).toBeNull();
    });
  });

  describe("listByUser", () => {
    it("lists owner-scoped conversations ordered by updatedAt DESC, createdAt DESC with clamped pagination", async () => {
      const { prisma, prismaMock } = createMockPrisma();
      const repo = new PrismaConversationRepository(prisma);
      const userId = crypto.randomUUID();
      const records = [makeConversation({ userId })];

      prismaMock.conversation.findMany.mockResolvedValueOnce(records);
      prismaMock.conversation.count.mockResolvedValueOnce(1);

      const res = await repo.listByUser(userId, { limit: 500, offset: -10 });

      expect(res).toEqual({ conversations: records, total: 1 });
      expect(prismaMock.conversation.findMany).toHaveBeenCalledWith({
        where: { userId },
        orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }],
        take: 100,
        skip: 0,
      });
      expect(prismaMock.conversation.count).toHaveBeenCalledWith({
        where: { userId },
      });
    });

    it("returns empty result for invalid userId without querying Prisma", async () => {
      const { prisma, prismaMock } = createMockPrisma();
      const repo = new PrismaConversationRepository(prisma);

      const res = await repo.listByUser("invalid-uuid");

      expect(res).toEqual({ conversations: [], total: 0 });
      expect(prismaMock.conversation.findMany).not.toHaveBeenCalled();
    });
  });

  describe("updateTitleForUser and deleteForUser", () => {
    it("updates title when owned and returns null when unowned/missing", async () => {
      const { prisma, txMock } = createMockPrisma();
      const repo = new PrismaConversationRepository(prisma);
      const userId = crypto.randomUUID();
      const convId = crypto.randomUUID();
      const updated = makeConversation({ id: convId, userId, title: "Renamed" });

      txMock.conversation.findFirst.mockResolvedValueOnce(makeConversation({ id: convId, userId }));
      txMock.conversation.update.mockResolvedValueOnce(updated);

      const result = await repo.updateTitleForUser(convId, userId, "  Renamed  ");
      expect(result).toEqual(updated);
      expect(txMock.conversation.update).toHaveBeenCalledWith({
        where: { id: convId },
        data: { title: "Renamed" },
      });

      txMock.conversation.findFirst.mockResolvedValueOnce(null);
      expect(await repo.updateTitleForUser(convId, crypto.randomUUID(), "Nope")).toBeNull();
    });

    it("deletes only when owned and returns boolean", async () => {
      const { prisma, prismaMock } = createMockPrisma();
      const repo = new PrismaConversationRepository(prisma);
      const userId = crypto.randomUUID();
      const convId = crypto.randomUUID();

      prismaMock.conversation.deleteMany.mockResolvedValueOnce({ count: 1 });
      expect(await repo.deleteForUser(convId, userId)).toBe(true);

      prismaMock.conversation.deleteMany.mockResolvedValueOnce({ count: 0 });
      expect(await repo.deleteForUser(convId, crypto.randomUUID())).toBe(false);

      expect(await repo.deleteForUser("invalid", userId)).toBe(false);
    });
  });

  describe("createMessageWithSequence", () => {
    it("locks conversation row FOR UPDATE, allocates sequential sequence_number, and updates updated_at", async () => {
      const { prisma, txMock } = createMockPrisma();
      const repo = new PrismaConversationRepository(prisma);
      const userId = crypto.randomUUID();
      const conversationId = crypto.randomUUID();

      const msg1 = makeMessage({ conversationId, sequenceNumber: 1, content: "First" });
      const msg2 = makeMessage({
        conversationId,
        sequenceNumber: 2,
        role: MESSAGE_ROLES.ASSISTANT,
        content: "Second",
      });

      txMock.$queryRaw
        .mockResolvedValueOnce([{ id: conversationId }])
        .mockResolvedValueOnce([{ max_seq: null }]);
      txMock.message.create.mockResolvedValueOnce(msg1);
      txMock.$executeRaw.mockResolvedValueOnce(1);

      const created1 = await repo.createMessageWithSequence({
        conversationId,
        userId,
        role: MESSAGE_ROLES.USER,
        content: "First",
        status: "completed",
        turnStatus: TURN_STATUSES.COMPLETED,
      });

      expect(created1.sequenceNumber).toBe(1);
      expect(txMock.$queryRaw).toHaveBeenCalledTimes(2);
      expect(txMock.message.create).toHaveBeenCalledWith({
        data: {
          conversationId,
          role: MESSAGE_ROLES.USER,
          content: "First",
          citationsJson: undefined,
          status: "completed",
          sequenceNumber: 1,
          turnStatus: TURN_STATUSES.COMPLETED,
          requestId: null,
          replyToMessageId: null,
        },
      });
      expect(txMock.$executeRaw).toHaveBeenCalledTimes(1);

      const lockOrder = txMock.$queryRaw.mock.invocationCallOrder[0];
      const maxOrder = txMock.$queryRaw.mock.invocationCallOrder[1];
      const createOrder = txMock.message.create.mock.invocationCallOrder[0];
      const updateOrder = txMock.$executeRaw.mock.invocationCallOrder[0];
      expect(lockOrder).toBeLessThan(maxOrder);
      expect(maxOrder).toBeLessThan(createOrder);
      expect(createOrder).toBeLessThan(updateOrder);

      const [lockTemplateStrings, ...lockParams] = txMock.$queryRaw.mock.calls[0];
      const lockSqlText = Array.from(lockTemplateStrings as TemplateStringsArray).join("?");
      expect(lockSqlText).toContain("FROM conversations");
      expect(lockSqlText).toContain("user_id =");
      expect(lockSqlText).toContain("FOR UPDATE");
      expect(lockParams).toEqual([conversationId, userId]);

      txMock.$queryRaw
        .mockResolvedValueOnce([{ id: conversationId }])
        .mockResolvedValueOnce([{ max_seq: 1 }]);
      txMock.message.create.mockResolvedValueOnce(msg2);
      txMock.$executeRaw.mockResolvedValueOnce(1);

      const created2 = await repo.createMessageWithSequence({
        conversationId,
        userId,
        role: MESSAGE_ROLES.ASSISTANT,
        content: "Second",
        status: "completed",
        turnStatus: TURN_STATUSES.PROCESSING,
      });

      expect(created2.sequenceNumber).toBe(2);
      expect(txMock.message.create).toHaveBeenLastCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            sequenceNumber: 2,
            turnStatus: TURN_STATUSES.PROCESSING,
          }),
        })
      );
    });

    it("rejects invalid requestId or replyToMessageId UUIDs before querying database", async () => {
      const { prisma, prismaMock } = createMockPrisma();
      const repo = new PrismaConversationRepository(prisma);
      const conversationId = crypto.randomUUID();
      const userId = crypto.randomUUID();

      await expect(
        repo.createMessageWithSequence({
          conversationId,
          userId,
          role: MESSAGE_ROLES.USER,
          content: "Hello",
          turnStatus: TURN_STATUSES.COMPLETED,
          requestId: "not-a-uuid",
        })
      ).rejects.toThrow("Invalid requestId UUID.");

      await expect(
        repo.createMessageWithSequence({
          conversationId,
          userId,
          role: MESSAGE_ROLES.ASSISTANT,
          content: "Hello",
          turnStatus: TURN_STATUSES.PROCESSING,
          replyToMessageId: "not-a-uuid",
        })
      ).rejects.toThrow("Invalid replyToMessageId UUID.");

      expect(prismaMock.$transaction).not.toHaveBeenCalled();
    });

    it("throws ConversationNotFoundError when conversation is missing or unowned", async () => {
      const { prisma, txMock } = createMockPrisma();
      const repo = new PrismaConversationRepository(prisma);
      const conversationId = crypto.randomUUID();
      const userId = crypto.randomUUID();

      txMock.$queryRaw.mockResolvedValueOnce([]);

      await expect(
        repo.createMessageWithSequence({
          conversationId,
          userId,
          role: MESSAGE_ROLES.USER,
          content: "Hello",
          status: "completed",
          turnStatus: TURN_STATUSES.COMPLETED,
        })
      ).rejects.toBeInstanceOf(ConversationNotFoundError);
      expect(txMock.message.create).not.toHaveBeenCalled();
    });

    it("maps Prisma P2002 unique constraint error to SequenceAllocationConflictError", async () => {
      const { prisma, txMock } = createMockPrisma();
      const repo = new PrismaConversationRepository(prisma);
      const conversationId = crypto.randomUUID();
      const userId = crypto.randomUUID();

      txMock.$queryRaw
        .mockResolvedValueOnce([{ id: conversationId }])
        .mockResolvedValueOnce([{ max_seq: 3 }]);
      txMock.message.create.mockRejectedValueOnce({ code: "P2002" });

      await expect(
        repo.createMessageWithSequence({
          conversationId,
          userId,
          role: MESSAGE_ROLES.USER,
          content: "Hello",
          status: "completed",
          turnStatus: TURN_STATUSES.COMPLETED,
        })
      ).rejects.toBeInstanceOf(SequenceAllocationConflictError);
    });

    it("rethrows non-P2002 database errors unchanged", async () => {
      const { prisma, txMock } = createMockPrisma();
      const repo = new PrismaConversationRepository(prisma);
      const conversationId = crypto.randomUUID();
      const userId = crypto.randomUUID();
      const dbError = Object.assign(new Error("connection reset"), { code: "ECONNRESET" });

      txMock.$queryRaw
        .mockResolvedValueOnce([{ id: conversationId }])
        .mockResolvedValueOnce([{ max_seq: 1 }]);
      txMock.message.create.mockRejectedValueOnce(dbError);

      await expect(
        repo.createMessageWithSequence({
          conversationId,
          userId,
          role: MESSAGE_ROLES.USER,
          content: "Hello",
          turnStatus: TURN_STATUSES.COMPLETED,
        })
      ).rejects.toBe(dbError);
    });
  });

  describe("message queries", () => {
    it("lists messages in ascending sequenceNumber order for owned conversation", async () => {
      const { prisma, prismaMock } = createMockPrisma();
      const repo = new PrismaConversationRepository(prisma);
      const userId = crypto.randomUUID();
      const conversation = makeConversation({ userId });
      const msgs = [
        makeMessage({ conversationId: conversation.id, sequenceNumber: 1 }),
        makeMessage({ conversationId: conversation.id, sequenceNumber: 2 }),
      ];

      prismaMock.conversation.findFirst.mockResolvedValueOnce(conversation);
      prismaMock.message.findMany.mockResolvedValueOnce(msgs);

      const res = await repo.listMessagesForConversation(conversation.id, userId);
      expect(res).toEqual(msgs);
      expect(prismaMock.message.findMany).toHaveBeenCalledWith({
        where: { conversationId: conversation.id },
        orderBy: { sequenceNumber: "asc" },
      });

      prismaMock.conversation.findFirst.mockResolvedValueOnce(null);
      expect(await repo.listMessagesForConversation(conversation.id, crypto.randomUUID())).toBeNull();
      expect(prismaMock.message.findMany).toHaveBeenCalledTimes(1);
    });

    it("lists messages after sequence watermark in ascending order, verifies ownership, and propagates DB errors", async () => {
      const { prisma, prismaMock } = createMockPrisma();
      const repo = new PrismaConversationRepository(prisma);
      const userId = crypto.randomUUID();
      const conversation = makeConversation({ userId });
      const msgs = [
        makeMessage({ conversationId: conversation.id, sequenceNumber: 5 }),
        makeMessage({ conversationId: conversation.id, sequenceNumber: 6 }),
      ];

      prismaMock.conversation.findFirst.mockResolvedValueOnce(conversation);
      prismaMock.message.findMany.mockResolvedValueOnce(msgs);

      const res = await repo.listMessagesAfterSequence(conversation.id, userId, 4);
      expect(res).toEqual(msgs);
      expect(prismaMock.message.findMany).toHaveBeenCalledWith({
        where: {
          conversationId: conversation.id,
          sequenceNumber: { gt: 4 },
        },
        orderBy: { sequenceNumber: "asc" },
      });

      prismaMock.conversation.findFirst.mockResolvedValueOnce(conversation);
      prismaMock.message.findMany.mockResolvedValueOnce([]);
      expect(await repo.listMessagesAfterSequence(conversation.id, userId, 10)).toEqual([]);

      prismaMock.conversation.findFirst.mockResolvedValueOnce(null);
      expect(
        await repo.listMessagesAfterSequence(conversation.id, crypto.randomUUID(), 4)
      ).toBeNull();

      expect(await repo.listMessagesAfterSequence("bad-id", userId, 0)).toBeNull();
      expect(prismaMock.message.findMany).toHaveBeenCalledTimes(2);

      await expect(
        repo.listMessagesAfterSequence(conversation.id, userId, -1)
      ).rejects.toThrow("afterSequenceNumber must be a non-negative integer.");
      await expect(
        repo.listMessagesAfterSequence(conversation.id, userId, 1.5)
      ).rejects.toThrow("afterSequenceNumber must be a non-negative integer.");

      const dbErr = new Error("DB read failed");
      prismaMock.conversation.findFirst.mockResolvedValueOnce(conversation);
      prismaMock.message.findMany.mockRejectedValueOnce(dbErr);
      await expect(
        repo.listMessagesAfterSequence(conversation.id, userId, 0)
      ).rejects.toBe(dbErr);
    });

    it("finds a message by ID scoped to owned conversation", async () => {
      const { prisma, prismaMock } = createMockPrisma();
      const repo = new PrismaConversationRepository(prisma);
      const userId = crypto.randomUUID();
      const conversation = makeConversation({ userId });
      const msg = makeMessage({ conversationId: conversation.id });

      prismaMock.conversation.findFirst.mockResolvedValueOnce(conversation);
      prismaMock.message.findFirst.mockResolvedValueOnce(msg);

      expect(await repo.findMessageByIdForConversation(msg.id, conversation.id, userId)).toEqual(
        msg
      );
      expect(await repo.findMessageByIdForConversation("invalid", conversation.id, userId)).toBeNull();
    });

    it("lists latest messages reversed back to ascending chronological order with clamped limit", async () => {
      const { prisma, prismaMock } = createMockPrisma();
      const repo = new PrismaConversationRepository(prisma);
      const userId = crypto.randomUUID();
      const conversation = makeConversation({ userId });
      const msg2 = makeMessage({ conversationId: conversation.id, sequenceNumber: 2 });
      const msg3 = makeMessage({ conversationId: conversation.id, sequenceNumber: 3 });

      prismaMock.conversation.findFirst.mockResolvedValueOnce(conversation);
      prismaMock.message.findMany.mockResolvedValueOnce([msg3, msg2]);

      const res = await repo.listLatestMessages(conversation.id, userId, { limit: 500 });
      expect(res).toEqual([msg2, msg3]);
      expect(prismaMock.message.findMany).toHaveBeenCalledWith({
        where: { conversationId: conversation.id },
        orderBy: { sequenceNumber: "desc" },
        take: 100,
      });

      prismaMock.conversation.findFirst.mockResolvedValueOnce(null);
      expect(await repo.listLatestMessages(conversation.id, crypto.randomUUID())).toBeNull();
      expect(prismaMock.message.findMany).toHaveBeenCalledTimes(1);
    });

    it("returns max sequence number, 0 when empty, and null when unowned", async () => {
      const { prisma, prismaMock } = createMockPrisma();
      const repo = new PrismaConversationRepository(prisma);
      const userId = crypto.randomUUID();
      const conversation = makeConversation({ userId });

      prismaMock.conversation.findFirst.mockResolvedValueOnce(conversation);
      prismaMock.message.aggregate.mockResolvedValueOnce({ _max: { sequenceNumber: 7 } });
      expect(await repo.getMaxSequenceNumber(conversation.id, userId)).toBe(7);

      prismaMock.conversation.findFirst.mockResolvedValueOnce(conversation);
      prismaMock.message.aggregate.mockResolvedValueOnce({ _max: { sequenceNumber: null } });
      expect(await repo.getMaxSequenceNumber(conversation.id, userId)).toBe(0);

      prismaMock.conversation.findFirst.mockResolvedValueOnce(null);
      expect(await repo.getMaxSequenceNumber(conversation.id, crypto.randomUUID())).toBeNull();
    });
  });

  describe("concurrency control (Phase 5.4.4)", () => {
    it("claims an idle conversation with parameterized FOR UPDATE and updated_at = NOW()", async () => {
      const { prisma, txMock } = createMockPrisma();
      const repo = new PrismaConversationRepository(prisma, { lockTimeoutMinutes: 5 });
      const userId = crypto.randomUUID();
      const conversationId = crypto.randomUUID();
      const requestId = crypto.randomUUID();
      const claimedConv = makeConversation({
        id: conversationId,
        userId,
        activeRequestId: requestId,
        processingHeartbeatAt: new Date("2026-12-08T06:45:00.000Z"),
      });

      txMock.$queryRaw.mockResolvedValueOnce([
        {
          id: conversationId,
          active_request_id: null,
          processing_heartbeat_at: null,
          is_active_lease: false,
        },
      ]);
      txMock.$executeRaw.mockResolvedValueOnce(1);
      txMock.conversation.findFirst.mockResolvedValueOnce(claimedConv);

      const result = await repo.claimConversation({
        conversationId,
        userId,
        requestId,
      });

      expect(result).toEqual({
        conversation: claimedConv,
        recoveredFromRequestId: null,
        recoveredMessageCount: 0,
      });

      const [selectStrings, ...selectParams] = txMock.$queryRaw.mock.calls[0];
      const selectSql = Array.from(selectStrings as TemplateStringsArray).join("?");
      expect(selectSql).toContain("FOR UPDATE");
      expect(selectSql).toContain("make_interval");
      expect(selectSql).toContain("user_id =");
      expect(selectParams).toEqual([5, conversationId, userId]);

      const [claimStrings, ...claimParams] = txMock.$executeRaw.mock.calls[0];
      const claimSql = Array.from(claimStrings as TemplateStringsArray).join("?");
      expect(claimSql).toContain("active_request_id =");
      expect(claimSql).toContain("processing_heartbeat_at = NOW()");
      expect(claimSql).toContain("updated_at = NOW()");
      expect(claimParams).toEqual([requestId, conversationId, userId]);

      expect(txMock.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
        txMock.$executeRaw.mock.invocationCallOrder[0]
      );
    });

    it("throws ConversationConflictError when an active non-stale lease exists", async () => {
      const { prisma, txMock } = createMockPrisma();
      const repo = new PrismaConversationRepository(prisma, { lockTimeoutMinutes: 5 });
      const userId = crypto.randomUUID();
      const conversationId = crypto.randomUUID();
      const activeRequestId = crypto.randomUUID();

      txMock.$queryRaw.mockResolvedValueOnce([
        {
          id: conversationId,
          active_request_id: activeRequestId,
          processing_heartbeat_at: new Date(),
          is_active_lease: true,
        },
      ]);

      await expect(
        repo.claimConversation({
          conversationId,
          userId,
          requestId: crypto.randomUUID(),
        })
      ).rejects.toMatchObject({
        name: "ConversationConflictError",
        activeRequestId,
      });
      expect(txMock.$executeRaw).not.toHaveBeenCalled();
    });

    it("throws ConversationNotFoundError when claiming missing or unowned conversation", async () => {
      const { prisma, txMock } = createMockPrisma();
      const repo = new PrismaConversationRepository(prisma, { lockTimeoutMinutes: 5 });

      txMock.$queryRaw.mockResolvedValueOnce([]);

      await expect(
        repo.claimConversation({
          conversationId: crypto.randomUUID(),
          userId: crypto.randomUUID(),
          requestId: crypto.randomUUID(),
        })
      ).rejects.toBeInstanceOf(ConversationNotFoundError);
    });

    it("recovers stale lease and marks only previous request's processing user message as failed", async () => {
      const { prisma, txMock } = createMockPrisma();
      const repo = new PrismaConversationRepository(prisma, { lockTimeoutMinutes: 5 });
      const userId = crypto.randomUUID();
      const conversationId = crypto.randomUUID();
      const previousRequestId = crypto.randomUUID();
      const newRequestId = crypto.randomUUID();
      const claimedConv = makeConversation({
        id: conversationId,
        userId,
        activeRequestId: newRequestId,
      });

      txMock.$queryRaw.mockResolvedValueOnce([
        {
          id: conversationId,
          active_request_id: previousRequestId,
          processing_heartbeat_at: new Date("2026-12-08T05:00:00.000Z"),
          is_active_lease: false,
        },
      ]);
      txMock.$executeRaw
        .mockResolvedValueOnce(1) // recover stale user message
        .mockResolvedValueOnce(1); // claim conversation
      txMock.conversation.findFirst.mockResolvedValueOnce(claimedConv);

      const result = await repo.claimConversation({
        conversationId,
        userId,
        requestId: newRequestId,
      });

      expect(result.recoveredFromRequestId).toBe(previousRequestId);
      expect(result.recoveredMessageCount).toBe(1);

      const [recoverStrings, ...recoverParams] = txMock.$executeRaw.mock.calls[0];
      const recoverSql = Array.from(recoverStrings as TemplateStringsArray).join("?");
      expect(recoverSql).toContain("UPDATE messages");
      expect(recoverSql).toContain("request_id =");
      expect(recoverSql).toContain("role =");
      expect(recoverSql).toContain("turn_status =");
      expect(recoverParams).toEqual([
        TURN_STATUSES.FAILED,
        conversationId,
        previousRequestId,
        MESSAGE_ROLES.USER,
        TURN_STATUSES.PROCESSING,
      ]);

      expect(txMock.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
        txMock.$executeRaw.mock.invocationCallOrder[0]
      );
      expect(txMock.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
        txMock.$executeRaw.mock.invocationCallOrder[1]
      );
    });

    it("recovers lease when active_request_id is set but processing_heartbeat_at is null", async () => {
      const { prisma, txMock } = createMockPrisma();
      const repo = new PrismaConversationRepository(prisma, { lockTimeoutMinutes: 5 });
      const userId = crypto.randomUUID();
      const conversationId = crypto.randomUUID();
      const previousRequestId = crypto.randomUUID();
      const newRequestId = crypto.randomUUID();

      txMock.$queryRaw.mockResolvedValueOnce([
        {
          id: conversationId,
          active_request_id: previousRequestId,
          processing_heartbeat_at: null,
          is_active_lease: false,
        },
      ]);
      txMock.$executeRaw.mockResolvedValueOnce(0).mockResolvedValueOnce(1);
      txMock.conversation.findFirst.mockResolvedValueOnce(
        makeConversation({ id: conversationId, userId, activeRequestId: newRequestId })
      );

      const result = await repo.claimConversation({
        conversationId,
        userId,
        requestId: newRequestId,
      });

      expect(result.recoveredFromRequestId).toBe(previousRequestId);
      expect(result.recoveredMessageCount).toBe(0);
    });

    it("renews heartbeat conditionally on active_request_id and sets updated_at = NOW()", async () => {
      const { prisma, prismaMock } = createMockPrisma();
      const repo = new PrismaConversationRepository(prisma, { lockTimeoutMinutes: 5 });
      const conversationId = crypto.randomUUID();
      const userId = crypto.randomUUID();
      const requestId = crypto.randomUUID();

      prismaMock.$executeRaw.mockResolvedValueOnce(1);
      expect(await repo.renewHeartbeat({ conversationId, userId, requestId })).toBe(true);

      const [hbStrings, ...hbParams] = prismaMock.$executeRaw.mock.calls[0];
      const hbSql = Array.from(hbStrings as TemplateStringsArray).join("?");
      expect(hbSql).toContain("processing_heartbeat_at = NOW()");
      expect(hbSql).toContain("updated_at = NOW()");
      expect(hbSql).toContain("active_request_id =");
      expect(hbParams).toEqual([conversationId, userId, requestId]);

      prismaMock.$executeRaw.mockResolvedValueOnce(0);
      expect(await repo.renewHeartbeat({ conversationId, userId, requestId })).toBe(false);
    });

    it("persists fenced assistant message in lock -> MAX -> insert -> reply update -> updated_at order", async () => {
      const { prisma, txMock } = createMockPrisma();
      const repo = new PrismaConversationRepository(prisma, { lockTimeoutMinutes: 5 });
      const conversationId = crypto.randomUUID();
      const userId = crypto.randomUUID();
      const requestId = crypto.randomUUID();
      const replyToMessageId = crypto.randomUUID();
      const assistantMsg = makeMessage({
        conversationId,
        role: MESSAGE_ROLES.ASSISTANT,
        sequenceNumber: 2,
        requestId,
        replyToMessageId,
      });

      txMock.$queryRaw
        .mockResolvedValueOnce([{ id: conversationId, active_request_id: requestId }])
        .mockResolvedValueOnce([{ max_seq: 1 }]);
      txMock.message.findFirst.mockResolvedValueOnce({
        id: replyToMessageId,
        turnStatus: TURN_STATUSES.PROCESSING,
      });
      txMock.message.create.mockResolvedValueOnce(assistantMsg);
      txMock.$executeRaw.mockResolvedValueOnce(1).mockResolvedValueOnce(1);

      const saved = await repo.persistFencedAssistantMessage({
        conversationId,
        userId,
        requestId,
        content: "Answer",
        turnStatus: TURN_STATUSES.COMPLETED,
        replyToMessageId,
        markReplyCompleted: true,
      });

      expect(saved).toEqual(assistantMsg);
      expect(txMock.message.findFirst).toHaveBeenCalledWith({
        where: {
          id: replyToMessageId,
          conversationId,
          requestId,
          role: MESSAGE_ROLES.USER,
        },
        select: { id: true, turnStatus: true },
      });
      expect(txMock.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
        txMock.message.findFirst.mock.invocationCallOrder[0]
      );
      expect(txMock.message.findFirst.mock.invocationCallOrder[0]).toBeLessThan(
        txMock.$queryRaw.mock.invocationCallOrder[1]
      );
      expect(txMock.$queryRaw.mock.invocationCallOrder[1]).toBeLessThan(
        txMock.message.create.mock.invocationCallOrder[0]
      );
      expect(txMock.message.create.mock.invocationCallOrder[0]).toBeLessThan(
        txMock.$executeRaw.mock.invocationCallOrder[0]
      );
      expect(txMock.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
        txMock.$executeRaw.mock.invocationCallOrder[1]
      );

      const [completeStrings, ...completeParams] = txMock.$executeRaw.mock.calls[0];
      const completeSql = Array.from(completeStrings as TemplateStringsArray).join("?");
      expect(completeSql).toContain("UPDATE messages");
      expect(completeSql).toContain("turn_status =");
      expect(completeParams).toEqual([
        TURN_STATUSES.COMPLETED,
        replyToMessageId,
        conversationId,
        requestId,
        MESSAGE_ROLES.USER,
        TURN_STATUSES.PROCESSING,
      ]);

      const [convUpdateStrings] = txMock.$executeRaw.mock.calls[1];
      const convUpdateSql = Array.from(convUpdateStrings as TemplateStringsArray).join("?");
      expect(convUpdateSql).toContain("UPDATE conversations");
      expect(convUpdateSql).toContain("updated_at = NOW()");
    });

    it("rejects missing, cross-conversation, cross-request, or non-user replyToMessageId before assistant insertion", async () => {
      const { prisma, txMock } = createMockPrisma();
      const repo = new PrismaConversationRepository(prisma, { lockTimeoutMinutes: 5 });
      const conversationId = crypto.randomUUID();
      const userId = crypto.randomUUID();
      const requestId = crypto.randomUUID();
      const replyToMessageId = crypto.randomUUID();

      txMock.$queryRaw.mockResolvedValueOnce([
        { id: conversationId, active_request_id: requestId },
      ]);
      txMock.message.findFirst.mockResolvedValueOnce(null);

      await expect(
        repo.persistFencedAssistantMessage({
          conversationId,
          userId,
          requestId,
          content: "Answer",
          turnStatus: TURN_STATUSES.COMPLETED,
          replyToMessageId,
          markReplyCompleted: true,
        })
      ).rejects.toBeInstanceOf(InvalidReplyReferenceError);

      expect(txMock.message.findFirst).toHaveBeenCalledWith({
        where: {
          id: replyToMessageId,
          conversationId,
          requestId,
          role: MESSAGE_ROLES.USER,
        },
        select: { id: true, turnStatus: true },
      });
      expect(txMock.message.create).not.toHaveBeenCalled();
    });

    it("rejects non-processing user message when markReplyCompleted is true before assistant insertion", async () => {
      const { prisma, txMock } = createMockPrisma();
      const repo = new PrismaConversationRepository(prisma, { lockTimeoutMinutes: 5 });
      const conversationId = crypto.randomUUID();
      const userId = crypto.randomUUID();
      const requestId = crypto.randomUUID();
      const replyToMessageId = crypto.randomUUID();

      txMock.$queryRaw.mockResolvedValueOnce([
        { id: conversationId, active_request_id: requestId },
      ]);
      txMock.message.findFirst.mockResolvedValueOnce({
        id: replyToMessageId,
        turnStatus: TURN_STATUSES.COMPLETED,
      });

      await expect(
        repo.persistFencedAssistantMessage({
          conversationId,
          userId,
          requestId,
          content: "Answer",
          turnStatus: TURN_STATUSES.COMPLETED,
          replyToMessageId,
          markReplyCompleted: true,
        })
      ).rejects.toThrow(
        "Cannot mark reply target completed because it is not in processing status."
      );
      expect(txMock.message.create).not.toHaveBeenCalled();
    });

    it("throws InvalidReplyReferenceError when completion update affects zero rows", async () => {
      const { prisma, txMock } = createMockPrisma();
      const repo = new PrismaConversationRepository(prisma, { lockTimeoutMinutes: 5 });
      const conversationId = crypto.randomUUID();
      const userId = crypto.randomUUID();
      const requestId = crypto.randomUUID();
      const replyToMessageId = crypto.randomUUID();

      txMock.$queryRaw
        .mockResolvedValueOnce([{ id: conversationId, active_request_id: requestId }])
        .mockResolvedValueOnce([{ max_seq: 1 }]);
      txMock.message.findFirst.mockResolvedValueOnce({
        id: replyToMessageId,
        turnStatus: TURN_STATUSES.PROCESSING,
      });
      txMock.message.create.mockResolvedValueOnce(
        makeMessage({ conversationId, role: MESSAGE_ROLES.ASSISTANT, sequenceNumber: 2 })
      );
      txMock.$executeRaw.mockResolvedValueOnce(0);

      await expect(
        repo.persistFencedAssistantMessage({
          conversationId,
          userId,
          requestId,
          content: "Answer",
          turnStatus: TURN_STATUSES.COMPLETED,
          replyToMessageId,
          markReplyCompleted: true,
        })
      ).rejects.toThrow(
        "Expected exactly one processing user message to be marked completed."
      );
    });

    it("throws ConversationLockLostError on fenced assistant write when lock is lost", async () => {
      const { prisma, txMock } = createMockPrisma();
      const repo = new PrismaConversationRepository(prisma, { lockTimeoutMinutes: 5 });
      const conversationId = crypto.randomUUID();

      txMock.$queryRaw.mockResolvedValueOnce([
        { id: conversationId, active_request_id: crypto.randomUUID() },
      ]);

      await expect(
        repo.persistFencedAssistantMessage({
          conversationId,
          userId: crypto.randomUUID(),
          requestId: crypto.randomUUID(),
          content: "Stale answer",
          turnStatus: TURN_STATUSES.COMPLETED,
        })
      ).rejects.toBeInstanceOf(ConversationLockLostError);
      expect(txMock.message.create).not.toHaveBeenCalled();
    });

    it("propagates non-P2002 errors in persistFencedAssistantMessage", async () => {
      const { prisma, txMock } = createMockPrisma();
      const repo = new PrismaConversationRepository(prisma, { lockTimeoutMinutes: 5 });
      const conversationId = crypto.randomUUID();
      const requestId = crypto.randomUUID();
      const dbErr = Object.assign(new Error("deadlock"), { code: "40P01" });

      txMock.$queryRaw
        .mockResolvedValueOnce([{ id: conversationId, active_request_id: requestId }])
        .mockResolvedValueOnce([{ max_seq: 1 }]);
      txMock.message.create.mockRejectedValueOnce(dbErr);

      await expect(
        repo.persistFencedAssistantMessage({
          conversationId,
          userId: crypto.randomUUID(),
          requestId,
          content: "Answer",
          turnStatus: TURN_STATUSES.COMPLETED,
        })
      ).rejects.toBe(dbErr);
    });

    it("updates summary when fenced and validates summary watermark message ownership", async () => {
      const { prisma, txMock } = createMockPrisma();
      const repo = new PrismaConversationRepository(prisma, { lockTimeoutMinutes: 5 });
      const conversationId = crypto.randomUUID();
      const userId = crypto.randomUUID();
      const requestId = crypto.randomUUID();
      const watermarkId = crypto.randomUUID();
      const updatedConv = makeConversation({
        id: conversationId,
        userId,
        summaryText: "Summary",
        summarizedUntilMessageId: watermarkId,
      });

      txMock.$queryRaw.mockResolvedValueOnce([
        { id: conversationId, active_request_id: requestId },
      ]);
      txMock.message.findFirst.mockResolvedValueOnce({ id: watermarkId });
      txMock.$executeRaw.mockResolvedValueOnce(1);
      txMock.conversation.findFirst.mockResolvedValueOnce(updatedConv);

      const res = await repo.updateSummaryIfFenced({
        conversationId,
        userId,
        requestId,
        summaryText: "Summary",
        summarizedUntilMessageId: watermarkId,
      });

      expect(res).toEqual(updatedConv);
      const [sumStrings, ...sumParams] = txMock.$executeRaw.mock.calls[0];
      const sumSql = Array.from(sumStrings as TemplateStringsArray).join("?");
      expect(sumSql).toContain("summary_text =");
      expect(sumSql).toContain("summarized_until_message_id =");
      expect(sumSql).toContain("updated_at = NOW()");
      expect(sumParams).toEqual(["Summary", watermarkId, conversationId, userId, requestId]);

      txMock.$queryRaw.mockResolvedValueOnce([
        { id: conversationId, active_request_id: requestId },
      ]);
      txMock.message.findFirst.mockResolvedValueOnce(null);

      await expect(
        repo.updateSummaryIfFenced({
          conversationId,
          userId,
          requestId,
          summaryText: "Summary",
          summarizedUntilMessageId: crypto.randomUUID(),
        })
      ).rejects.toThrow("Summary watermark message does not belong to conversation.");

      txMock.$queryRaw.mockResolvedValueOnce([
        { id: conversationId, active_request_id: crypto.randomUUID() },
      ]);

      await expect(
        repo.updateSummaryIfFenced({
          conversationId,
          userId,
          requestId,
          summaryText: "Summary",
          summarizedUntilMessageId: watermarkId,
        })
      ).rejects.toBeInstanceOf(ConversationLockLostError);
    });

    it("releases claim conditionally on active_request_id and sets updated_at = NOW()", async () => {
      const { prisma, prismaMock } = createMockPrisma();
      const repo = new PrismaConversationRepository(prisma, { lockTimeoutMinutes: 5 });
      const conversationId = crypto.randomUUID();
      const userId = crypto.randomUUID();
      const requestId = crypto.randomUUID();

      prismaMock.$executeRaw.mockResolvedValueOnce(1);
      expect(
        await repo.releaseConversationClaim({ conversationId, userId, requestId })
      ).toBe(true);

      const [relStrings, ...relParams] = prismaMock.$executeRaw.mock.calls[0];
      const relSql = Array.from(relStrings as TemplateStringsArray).join("?");
      expect(relSql).toContain("active_request_id = NULL");
      expect(relSql).toContain("processing_heartbeat_at = NULL");
      expect(relSql).toContain("updated_at = NOW()");
      expect(relSql).toContain("active_request_id =");
      expect(relParams).toEqual([conversationId, userId, requestId]);

      prismaMock.$executeRaw.mockResolvedValueOnce(0);
      expect(
        await repo.releaseConversationClaim({ conversationId, userId, requestId })
      ).toBe(false);
    });

    it("persists fenced user message with processing status, requestId, atomic sequence, and updated_at", async () => {
      const { prisma, txMock } = createMockPrisma();
      const repo = new PrismaConversationRepository(prisma, { lockTimeoutMinutes: 5 });
      const conversationId = crypto.randomUUID();
      const userId = crypto.randomUUID();
      const requestId = crypto.randomUUID();

      txMock.$queryRaw
        .mockResolvedValueOnce([{ id: conversationId, active_request_id: requestId }])
        .mockResolvedValueOnce([{ max_seq: 4 }]);
      const created = makeMessage({
        conversationId,
        role: MESSAGE_ROLES.USER,
        content: "Follow-up question",
        sequenceNumber: 5,
        turnStatus: TURN_STATUSES.PROCESSING,
        requestId,
      });
      txMock.message.create.mockResolvedValueOnce(created);
      txMock.$executeRaw.mockResolvedValueOnce(1);

      const res = await repo.persistFencedUserMessage({
        conversationId,
        userId,
        requestId,
        content: "Follow-up question",
      });

      expect(res.sequenceNumber).toBe(5);
      expect(res.turnStatus).toBe(TURN_STATUSES.PROCESSING);
      expect(res.requestId).toBe(requestId);
      expect(txMock.message.create).toHaveBeenCalledWith({
        data: {
          conversationId,
          role: MESSAGE_ROLES.USER,
          content: "Follow-up question",
          sequenceNumber: 5,
          turnStatus: TURN_STATUSES.PROCESSING,
          requestId,
        },
      });
      const [convUpdateStrings] = txMock.$executeRaw.mock.calls[0];
      expect(Array.from(convUpdateStrings as TemplateStringsArray).join("?")).toContain(
        "UPDATE conversations"
      );
    });

    it("rejects persistFencedUserMessage on missing/unowned conversation or lost/stale claim", async () => {
      const { prisma, txMock } = createMockPrisma();
      const repo = new PrismaConversationRepository(prisma, { lockTimeoutMinutes: 5 });
      const conversationId = crypto.randomUUID();
      const userId = crypto.randomUUID();
      const requestId = crypto.randomUUID();

      // Missing or wrong owner
      txMock.$queryRaw.mockResolvedValueOnce([]);
      await expect(
        repo.persistFencedUserMessage({
          conversationId,
          userId,
          requestId,
          content: "Hello",
        })
      ).rejects.toBeInstanceOf(ConversationNotFoundError);

      // Superseded/stale claim
      txMock.$queryRaw.mockResolvedValueOnce([
        { id: conversationId, active_request_id: crypto.randomUUID() },
      ]);
      await expect(
        repo.persistFencedUserMessage({
          conversationId,
          userId,
          requestId,
          content: "Hello",
        })
      ).rejects.toBeInstanceOf(ConversationLockLostError);
      expect(txMock.message.create).not.toHaveBeenCalled();
    });

    it("marks processing user message failed when fenced, is idempotent on repeats, and never touches completed/other-request messages", async () => {
      const { prisma, txMock } = createMockPrisma();
      const repo = new PrismaConversationRepository(prisma, { lockTimeoutMinutes: 5 });
      const conversationId = crypto.randomUUID();
      const userId = crypto.randomUUID();
      const requestId = crypto.randomUUID();
      const messageId = crypto.randomUUID();

      // 1. Successful processing -> failed transition updates conversations.updated_at
      txMock.$queryRaw.mockResolvedValueOnce([
        { id: conversationId, active_request_id: requestId },
      ]);
      txMock.$executeRaw.mockResolvedValueOnce(1).mockResolvedValueOnce(1);

      const first = await repo.markUserMessageFailedIfFenced({
        conversationId,
        userId,
        requestId,
        messageId,
      });
      expect(first).toEqual({ updated: true });
      const [msgSqlStrings, ...msgParams] = txMock.$executeRaw.mock.calls[0];
      const msgSql = Array.from(msgSqlStrings as TemplateStringsArray).join("?");
      expect(msgSql).toContain("UPDATE messages");
      expect(msgSql).toContain("turn_status =");
      expect(msgParams).toEqual([
        TURN_STATUSES.FAILED,
        messageId,
        conversationId,
        requestId,
        MESSAGE_ROLES.USER,
        TURN_STATUSES.PROCESSING,
      ]);
      expect(txMock.$executeRaw).toHaveBeenCalledTimes(2);

      // 2. Repeated call / already completed / different requestId returns updated: false without touching updated_at
      txMock.$queryRaw.mockResolvedValueOnce([
        { id: conversationId, active_request_id: requestId },
      ]);
      txMock.$executeRaw.mockResolvedValueOnce(0);

      const second = await repo.markUserMessageFailedIfFenced({
        conversationId,
        userId,
        requestId,
        messageId,
      });
      expect(second).toEqual({ updated: false });
      expect(txMock.$executeRaw).toHaveBeenCalledTimes(3);

      // 3. Stale request claim is rejected with ConversationLockLostError
      txMock.$queryRaw.mockResolvedValueOnce([
        { id: conversationId, active_request_id: crypto.randomUUID() },
      ]);
      await expect(
        repo.markUserMessageFailedIfFenced({
          conversationId,
          userId,
          requestId,
          messageId,
        })
      ).rejects.toBeInstanceOf(ConversationLockLostError);
    });
  });
});
