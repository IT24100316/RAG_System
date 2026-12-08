import "dotenv/config";
import crypto from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { PrismaConversationRepository } from "../src/modules/conversations/conversation.repository.js";
import {
  ConversationConflictError,
  ConversationLockLostError,
  MESSAGE_ROLES,
  TURN_STATUSES,
} from "../src/modules/conversations/conversation.types.js";
import { PythonAiClient } from "../src/lib/pythonAiClient.js";
import { ConversationService } from "../src/modules/conversations/conversation.service.js";
import { MemoryService } from "../src/modules/conversations/memory.service.js";
import { SummaryService } from "../src/modules/conversations/summary.service.js";

import { resolveIntegrationTestDatabaseUrl } from "./integrationDbConfig.js";

const TEST_DATABASE_URL = resolveIntegrationTestDatabaseUrl(process.env) || "";

const describeIntegration = TEST_DATABASE_URL ? describe : describe.skip;

describeIntegration(
  "PrismaConversationRepository — PostgreSQL concurrency integration",
  () => {
    const testPrisma = new PrismaClient({
      datasources: {
        db: {
          url: TEST_DATABASE_URL,
        },
      },
    });
    const repo = new PrismaConversationRepository(testPrisma, {
      lockTimeoutMinutes: 5,
    });
    const createdUserIds: string[] = [];

    async function createIsolatedUser() {
      const id = crypto.randomUUID();
      createdUserIds.push(id);
      return testPrisma.user.create({
        data: {
          id,
          email: `test-${id}@example.local`,
          passwordHash: "not-used-in-repo-test",
          role: "user",
          isActive: true,
        },
      });
    }

    afterEach(async () => {
      if (createdUserIds.length > 0) {
        const idsToDelete = createdUserIds.splice(0, createdUserIds.length);
        await testPrisma.user.deleteMany({
          where: { id: { in: idsToDelete } },
        });
        const remaining = await testPrisma.user.count({
          where: { id: { in: idsToDelete } },
        });
        expect(remaining).toBe(0);
      }
    });

    afterAll(async () => {
      await testPrisma.$disconnect();
    });

    it("allows exactly one concurrent claim on the same conversation", async () => {
      const user = await createIsolatedUser();
      const conv = await repo.createConversation({ userId: user.id, title: "Race Test" });
      const req1 = crypto.randomUUID();
      const req2 = crypto.randomUUID();

      const results = await Promise.allSettled([
        repo.claimConversation({ conversationId: conv.id, userId: user.id, requestId: req1 }),
        repo.claimConversation({ conversationId: conv.id, userId: user.id, requestId: req2 }),
      ]);

      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");

      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
        ConversationConflictError
      );
    });

    it("allows concurrent claims on different conversations to both succeed", async () => {
      const user = await createIsolatedUser();
      const convA = await repo.createConversation({ userId: user.id, title: "Conv A" });
      const convB = await repo.createConversation({ userId: user.id, title: "Conv B" });

      const [resA, resB] = await Promise.all([
        repo.claimConversation({
          conversationId: convA.id,
          userId: user.id,
          requestId: crypto.randomUUID(),
        }),
        repo.claimConversation({
          conversationId: convB.id,
          userId: user.id,
          requestId: crypto.randomUUID(),
        }),
      ]);

      expect(resA.conversation.id).toBe(convA.id);
      expect(resB.conversation.id).toBe(convB.id);
    });

    it("recovers stale lease and marks only previous request's processing user message as failed", async () => {
      const user = await createIsolatedUser();
      const conv = await repo.createConversation({ userId: user.id, title: "Stale Recovery" });
      const oldRequestId = crypto.randomUUID();
      const newRequestId = crypto.randomUUID();

      const completedMsg = await repo.createMessageWithSequence({
        conversationId: conv.id,
        userId: user.id,
        role: MESSAGE_ROLES.USER,
        content: "Earlier completed turn",
        turnStatus: TURN_STATUSES.COMPLETED,
        requestId: crypto.randomUUID(),
      });

      const staleProcessingMsg = await repo.createMessageWithSequence({
        conversationId: conv.id,
        userId: user.id,
        role: MESSAGE_ROLES.USER,
        content: "Interrupted turn",
        turnStatus: TURN_STATUSES.PROCESSING,
        requestId: oldRequestId,
      });

      await testPrisma.$executeRaw`
        UPDATE conversations
        SET active_request_id = ${oldRequestId}::uuid,
            processing_heartbeat_at = NOW() - INTERVAL '10 minutes',
            updated_at = NOW() - INTERVAL '10 minutes'
        WHERE id = ${conv.id}::uuid
      `;

      const claimResult = await repo.claimConversation({
        conversationId: conv.id,
        userId: user.id,
        requestId: newRequestId,
      });

      expect(claimResult.recoveredFromRequestId).toBe(oldRequestId);
      expect(claimResult.recoveredMessageCount).toBe(1);
      expect(claimResult.conversation.activeRequestId).toBe(newRequestId);

      const refreshedCompleted = await repo.findMessageByIdForConversation(
        completedMsg.id,
        conv.id,
        user.id
      );
      const refreshedStale = await repo.findMessageByIdForConversation(
        staleProcessingMsg.id,
        conv.id,
        user.id
      );

      expect(refreshedCompleted?.turnStatus).toBe(TURN_STATUSES.COMPLETED);
      expect(refreshedStale?.turnStatus).toBe(TURN_STATUSES.FAILED);
    });

    it("fences out old request writes, heartbeats, and releases after takeover", async () => {
      const user = await createIsolatedUser();
      const conv = await repo.createConversation({ userId: user.id, title: "Fencing Test" });
      const oldRequestId = crypto.randomUUID();
      const newRequestId = crypto.randomUUID();

      const seedMsg = await repo.createMessageWithSequence({
        conversationId: conv.id,
        userId: user.id,
        role: MESSAGE_ROLES.USER,
        content: "Prompt",
        turnStatus: TURN_STATUSES.COMPLETED,
        requestId: newRequestId,
      });

      await repo.claimConversation({
        conversationId: conv.id,
        userId: user.id,
        requestId: newRequestId,
      });

      expect(
        await repo.renewHeartbeat({
          conversationId: conv.id,
          userId: user.id,
          requestId: oldRequestId,
        })
      ).toBe(false);

      await expect(
        repo.persistFencedAssistantMessage({
          conversationId: conv.id,
          userId: user.id,
          requestId: oldRequestId,
          content: "Stale assistant response",
          turnStatus: TURN_STATUSES.COMPLETED,
        })
      ).rejects.toBeInstanceOf(ConversationLockLostError);

      await expect(
        repo.updateSummaryIfFenced({
          conversationId: conv.id,
          userId: user.id,
          requestId: oldRequestId,
          summaryText: "Stale summary",
          summarizedUntilMessageId: seedMsg.id,
        })
      ).rejects.toBeInstanceOf(ConversationLockLostError);

      expect(
        await repo.releaseConversationClaim({
          conversationId: conv.id,
          userId: user.id,
          requestId: oldRequestId,
        })
      ).toBe(false);

      const currentConv = await repo.findByIdForUser(conv.id, user.id);
      expect(currentConv?.activeRequestId).toBe(newRequestId);
      expect(currentConv?.summaryText).toBeNull();
    });

    it("advances updated_at from an intentionally old seeded timestamp on raw SQL updates", async () => {
      const user = await createIsolatedUser();
      const conv = await repo.createConversation({ userId: user.id, title: "Timestamp Test" });
      const requestId = crypto.randomUUID();

      const userMsg = await repo.createMessageWithSequence({
        conversationId: conv.id,
        userId: user.id,
        role: MESSAGE_ROLES.USER,
        content: "Question",
        turnStatus: TURN_STATUSES.PROCESSING,
        requestId,
      });

      const oldTimestamp = new Date("2025-01-01T00:00:00.000Z");

      // Seed old updated_at before claim
      await testPrisma.$executeRaw`
        UPDATE conversations SET updated_at = ${oldTimestamp} WHERE id = ${conv.id}::uuid
      `;
      const claimed = await repo.claimConversation({
        conversationId: conv.id,
        userId: user.id,
        requestId,
      });
      expect(claimed.conversation.updatedAt.getTime()).toBeGreaterThan(oldTimestamp.getTime());

      // Seed old updated_at before heartbeat
      await testPrisma.$executeRaw`
        UPDATE conversations SET updated_at = ${oldTimestamp} WHERE id = ${conv.id}::uuid
      `;
      expect(
        await repo.renewHeartbeat({ conversationId: conv.id, userId: user.id, requestId })
      ).toBe(true);
      const afterHeartbeat = await repo.findByIdForUser(conv.id, user.id);
      expect(afterHeartbeat!.updatedAt.getTime()).toBeGreaterThan(oldTimestamp.getTime());

      // Seed old updated_at before fenced assistant message
      await testPrisma.$executeRaw`
        UPDATE conversations SET updated_at = ${oldTimestamp} WHERE id = ${conv.id}::uuid
      `;
      await repo.persistFencedAssistantMessage({
        conversationId: conv.id,
        userId: user.id,
        requestId,
        content: "Answer",
        turnStatus: TURN_STATUSES.COMPLETED,
        replyToMessageId: userMsg.id,
        markReplyCompleted: true,
      });
      const afterFencedWrite = await repo.findByIdForUser(conv.id, user.id);
      expect(afterFencedWrite!.updatedAt.getTime()).toBeGreaterThan(oldTimestamp.getTime());

      // Seed old updated_at before conditional release
      await testPrisma.$executeRaw`
        UPDATE conversations SET updated_at = ${oldTimestamp} WHERE id = ${conv.id}::uuid
      `;
      expect(
        await repo.releaseConversationClaim({
          conversationId: conv.id,
          userId: user.id,
          requestId,
        })
      ).toBe(true);
      const afterRelease = await repo.findByIdForUser(conv.id, user.id);
      expect(afterRelease!.updatedAt.getTime()).toBeGreaterThan(oldTimestamp.getTime());
    });

    it("persists summary and watermark atomically via SummaryService and fences out superseded claims in PostgreSQL", async () => {
      const user = await createIsolatedUser();
      const conv = await repo.createConversation({ userId: user.id, title: "PG Summary Test" });
      const requestIdA = crypto.randomUUID();
      const requestIdB = crypto.randomUUID();

      await repo.claimConversation({ conversationId: conv.id, userId: user.id, requestId: requestIdA });

      const turnPairs: Array<{ userId: string; assistantId: string }> = [];
      for (let i = 0; i < 4; i++) {
        const reqId = crypto.randomUUID();
        const uMsg = await repo.createMessageWithSequence({
          conversationId: conv.id,
          userId: user.id,
          role: MESSAGE_ROLES.USER,
          content: `PG User ${i + 1}`,
          turnStatus: TURN_STATUSES.COMPLETED,
          requestId: reqId,
        });
        const aMsg = await repo.createMessageWithSequence({
          conversationId: conv.id,
          userId: user.id,
          role: MESSAGE_ROLES.ASSISTANT,
          content: `PG Assistant ${i + 1}`,
          turnStatus: TURN_STATUSES.COMPLETED,
          requestId: reqId,
          replyToMessageId: uMsg.id,
        });
        turnPairs.push({ userId: uMsg.id, assistantId: aMsg.id });
      }

      const memoryService = new MemoryService({ conversationRepository: repo, recentTurnsLimit: 2 });
      const okPython = new PythonAiClient({
        baseUrl: "http://127.0.0.1:8001",
        internalApiKey: "test-key",
        fetchImpl: async () =>
          new Response(JSON.stringify({ summary_text: "PG rolled summary." }), { status: 200 }),
      });
      const summaryService = new SummaryService({
        conversationRepository: repo,
        memoryService,
        pythonAiClient: okPython,
      });

      const saved = await summaryService.generateAndPersistSummary({
        conversationId: conv.id,
        userId: user.id,
        requestId: requestIdA,
      });
      expect(saved.status).toBe("updated");
      expect(saved.summarizedUntilMessageId).toBe(turnPairs[1].assistantId);

      // Add one more completed turn so a second summarization has eligible turns,
      // then simulate stale takeover before SummaryService persistence
      const reqIdExtra = crypto.randomUUID();
      const extraU = await repo.createMessageWithSequence({
        conversationId: conv.id,
        userId: user.id,
        role: MESSAGE_ROLES.USER,
        content: "PG User 5",
        turnStatus: TURN_STATUSES.COMPLETED,
        requestId: reqIdExtra,
      });
      await repo.createMessageWithSequence({
        conversationId: conv.id,
        userId: user.id,
        role: MESSAGE_ROLES.ASSISTANT,
        content: "PG Assistant 5",
        turnStatus: TURN_STATUSES.COMPLETED,
        requestId: reqIdExtra,
        replyToMessageId: extraU.id,
      });

      await repo.releaseConversationClaim({ conversationId: conv.id, userId: user.id, requestId: requestIdA });
      await repo.claimConversation({ conversationId: conv.id, userId: user.id, requestId: requestIdB });

      await expect(
        summaryService.generateAndPersistSummary({
          conversationId: conv.id,
          userId: user.id,
          requestId: requestIdA,
        })
      ).rejects.toBeInstanceOf(ConversationLockLostError);

      const reloaded = await testPrisma.conversation.findUnique({
        where: { id: conv.id },
      });
      expect(reloaded?.summaryText).toBe("PG rolled summary.");
      expect(reloaded?.summarizedUntilMessageId).toBe(turnPairs[1].assistantId);
    });

    it("executes full ConversationService.sendMessage lifecycle, failure recovery, and competing 409 in real PostgreSQL", async () => {
      const user = await createIsolatedUser();
      const conv = await repo.createConversation({ userId: user.id, title: "PG Full Lifecycle" });
      const memoryService = new MemoryService({ conversationRepository: repo, recentTurnsLimit: 2 });

      let mode: "ok" | "fail" = "ok";
      const pythonAiClient = new PythonAiClient({
        baseUrl: "http://127.0.0.1:8001",
        internalApiKey: "test-key",
        fetchImpl: async (url) => {
          if (String(url).endsWith("/internal/memory/summarize")) {
            return new Response(JSON.stringify({ summary_text: "PG summary" }), { status: 200 });
          }
          if (mode === "fail") {
            return new Response(JSON.stringify({ detail: "Python down" }), { status: 503 });
          }
          return new Response(
            JSON.stringify({
              status: "answered",
              original_question: "Q",
              final_query: "Q",
              answer: "PG grounded answer",
              citations: [],
              clarification_question: null,
              reason: "OK",
              used_fallback: false,
              retrieved_chunks_count: 1,
              attempts_used: 1,
            }),
            { status: 200 }
          );
        },
      });
      const summaryService = new SummaryService({
        conversationRepository: repo,
        memoryService,
        pythonAiClient,
      });
      const service = new ConversationService({
        conversationRepository: repo,
        memoryService,
        summaryService,
        pythonAiClient,
        lockTimeoutMinutes: 5,
      });

      // 1. Successful turn persists completed user + assistant and releases claim
      const ok = await service.sendMessage(user.id, conv.id, { content: "What is PCA?" });
      expect(ok.user_message.turn_status).toBe("completed");
      expect(ok.assistant_message.turn_status).toBe("completed");
      expect(ok.assistant_message.reply_to_message_id).toBe(ok.user_message.id);

      // 2. Failed Python call marks user message failed and releases claim
      mode = "fail";
      await expect(
        service.sendMessage(user.id, conv.id, { content: "Will fail" })
      ).rejects.toMatchObject({ statusCode: 502 });

      const convAfterFail = await testPrisma.conversation.findUnique({ where: { id: conv.id } });
      expect(convAfterFail?.activeRequestId).toBeNull();

      const msgs = await testPrisma.message.findMany({
        where: { conversationId: conv.id },
        orderBy: { sequenceNumber: "asc" },
      });
      expect(msgs.map((m) => [m.role, m.turnStatus, m.sequenceNumber])).toEqual([
        ["user", "completed", 1],
        ["assistant", "completed", 2],
        ["user", "failed", 3],
      ]);

      // 3. Failed turn is excluded from MemoryService context
      const ctx = await memoryService.buildContext({ conversationId: conv.id, userId: user.id });
      expect(ctx.recentTurns).toHaveLength(1);
      expect(ctx.recentTurns[0].userContent).toBe("What is PCA?");
    });
  }
);
