import { Prisma, type PrismaClient } from "@prisma/client";

import { getEnv } from "../../config/env";
import { prisma as defaultPrisma } from "../../lib/prisma";
import { isValidUuid } from "../auth/jwt.service";
import {
  ConversationConflictError,
  ConversationLockLostError,
  ConversationNotFoundError,
  InvalidReplyReferenceError,
  MESSAGE_ROLES,
  SequenceAllocationConflictError,
  TURN_STATUSES,
  type ClaimConversationInput,
  type ClaimConversationResult,
  type ConversationRecord,
  type ConversationRepository,
  type CreateConversationInput,
  type CreateMessageInput,
  type HeartbeatInput,
  type ListConversationsOptions,
  type ListConversationsResult,
  type ListLatestMessagesOptions,
  type MarkUserMessageFailedInput,
  type MarkUserMessageFailedResult,
  type MessageRecord,
  type PersistFencedAssistantMessageInput,
  type PersistFencedUserMessageInput,
  type ReleaseClaimInput,
  type UpdateFencedSummaryInput,
} from "./conversation.types";

const DEFAULT_CONVERSATION_TITLE = "New Conversation";
const MAX_TITLE_LENGTH = 255;
const DEFAULT_LIST_LIMIT = 20;
const MAX_LIST_LIMIT = 100;

function normalizeTitle(rawTitle: string | undefined): string {
  if (typeof rawTitle !== "string") {
    return DEFAULT_CONVERSATION_TITLE;
  }
  const trimmed = rawTitle.trim();
  if (!trimmed) {
    return DEFAULT_CONVERSATION_TITLE;
  }
  return trimmed.slice(0, MAX_TITLE_LENGTH);
}

function clampLimit(limit: number | undefined): number {
  if (typeof limit !== "number" || !Number.isFinite(limit)) {
    return DEFAULT_LIST_LIMIT;
  }
  const intVal = Math.floor(limit);
  return Math.max(1, Math.min(MAX_LIST_LIMIT, intVal));
}

function clampOffset(offset: number | undefined): number {
  if (typeof offset !== "number" || !Number.isFinite(offset)) {
    return 0;
  }
  return Math.max(0, Math.floor(offset));
}

function isUniqueConstraintError(err: unknown): boolean {
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
    return true;
  }
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: unknown }).code === "P2002"
  );
}

export class PrismaConversationRepository implements ConversationRepository {
  private readonly prisma: PrismaClient;
  private readonly lockTimeoutMinutesOverride?: number;

  constructor(
    prismaClient: PrismaClient = defaultPrisma,
    options?: { lockTimeoutMinutes?: number }
  ) {
    this.prisma = prismaClient;
    if (options?.lockTimeoutMinutes !== undefined) {
      if (
        !Number.isInteger(options.lockTimeoutMinutes) ||
        options.lockTimeoutMinutes <= 0
      ) {
        throw new Error("lockTimeoutMinutes must be a positive integer.");
      }
      this.lockTimeoutMinutesOverride = options.lockTimeoutMinutes;
    }
  }

  private resolveLockTimeoutMinutes(): number {
    if (this.lockTimeoutMinutesOverride !== undefined) {
      return this.lockTimeoutMinutesOverride;
    }
    return getEnv().CONVERSATION_LOCK_TIMEOUT_MINUTES;
  }

  async createConversation(
    input: CreateConversationInput
  ): Promise<ConversationRecord> {
    if (!isValidUuid(input.userId)) {
      throw new Error("Invalid userId UUID.");
    }

    return this.prisma.conversation.create({
      data: {
        userId: input.userId.trim(),
        title: normalizeTitle(input.title),
      },
    });
  }

  async findByIdForUser(
    conversationId: string,
    userId: string
  ): Promise<ConversationRecord | null> {
    if (!isValidUuid(conversationId) || !isValidUuid(userId)) {
      return null;
    }

    return this.prisma.conversation.findFirst({
      where: {
        id: conversationId.trim(),
        userId: userId.trim(),
      },
    });
  }

  async listByUser(
    userId: string,
    options: ListConversationsOptions = {}
  ): Promise<ListConversationsResult> {
    if (!isValidUuid(userId)) {
      return { conversations: [], total: 0 };
    }

    const cleanUserId = userId.trim();
    const take = clampLimit(options.limit);
    const skip = clampOffset(options.offset);

    const [conversations, total] = await Promise.all([
      this.prisma.conversation.findMany({
        where: { userId: cleanUserId },
        orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }],
        take,
        skip,
      }),
      this.prisma.conversation.count({
        where: { userId: cleanUserId },
      }),
    ]);

    return { conversations, total };
  }

  async updateTitleForUser(
    conversationId: string,
    userId: string,
    title: string
  ): Promise<ConversationRecord | null> {
    if (!isValidUuid(conversationId) || !isValidUuid(userId)) {
      return null;
    }

    const cleanConversationId = conversationId.trim();
    const cleanUserId = userId.trim();
    const cleanTitle = normalizeTitle(title);

    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.conversation.findFirst({
        where: { id: cleanConversationId, userId: cleanUserId },
      });
      if (!existing) {
        return null;
      }

      return tx.conversation.update({
        where: { id: cleanConversationId },
        data: { title: cleanTitle },
      });
    });
  }

  async deleteForUser(conversationId: string, userId: string): Promise<boolean> {
    if (!isValidUuid(conversationId) || !isValidUuid(userId)) {
      return false;
    }

    const result = await this.prisma.conversation.deleteMany({
      where: {
        id: conversationId.trim(),
        userId: userId.trim(),
      },
    });

    return result.count > 0;
  }

  async getMetadataForUser(
    conversationId: string,
    userId: string
  ): Promise<ConversationRecord | null> {
    return this.findByIdForUser(conversationId, userId);
  }

  async createMessageWithSequence(
    input: CreateMessageInput
  ): Promise<MessageRecord> {
    if (!isValidUuid(input.conversationId) || !isValidUuid(input.userId)) {
      throw new ConversationNotFoundError();
    }

    if (input.requestId !== undefined && input.requestId !== null) {
      if (!isValidUuid(input.requestId)) {
        throw new Error("Invalid requestId UUID.");
      }
    }

    if (input.replyToMessageId !== undefined && input.replyToMessageId !== null) {
      if (!isValidUuid(input.replyToMessageId)) {
        throw new Error("Invalid replyToMessageId UUID.");
      }
    }

    const cleanConversationId = input.conversationId.trim();
    const cleanUserId = input.userId.trim();
    const cleanRequestId =
      input.requestId !== undefined && input.requestId !== null
        ? input.requestId.trim()
        : null;
    const cleanReplyToMessageId =
      input.replyToMessageId !== undefined && input.replyToMessageId !== null
        ? input.replyToMessageId.trim()
        : null;

    try {
      return await this.prisma.$transaction(async (tx) => {
        // Lock the owner-scoped conversation row before reading MAX(sequence_number).
        const lockedRows = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id
          FROM conversations
          WHERE id = ${cleanConversationId}::uuid
            AND user_id = ${cleanUserId}::uuid
          FOR UPDATE
        `;

        if (lockedRows.length === 0) {
          throw new ConversationNotFoundError();
        }

        const maxRows = await tx.$queryRaw<Array<{ max_seq: number | null }>>`
          SELECT MAX(sequence_number)::int AS max_seq
          FROM messages
          WHERE conversation_id = ${cleanConversationId}::uuid
        `;
        const nextSequenceNumber = (maxRows[0]?.max_seq ?? 0) + 1;

        const message = await tx.message.create({
          data: {
            conversationId: cleanConversationId,
            role: input.role,
            content: input.content,
            citationsJson:
              input.citationsJson === null
                ? Prisma.JsonNull
                : input.citationsJson ?? undefined,
            status: input.status ?? null,
            sequenceNumber: nextSequenceNumber,
            turnStatus: input.turnStatus,
            requestId: cleanRequestId,
            replyToMessageId: cleanReplyToMessageId,
          },
        });

        await tx.$executeRaw`
          UPDATE conversations
          SET updated_at = NOW()
          WHERE id = ${cleanConversationId}::uuid
            AND user_id = ${cleanUserId}::uuid
        `;

        return message;
      });
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        throw new SequenceAllocationConflictError();
      }
      throw err;
    }
  }

  async listMessagesForConversation(
    conversationId: string,
    userId: string
  ): Promise<MessageRecord[] | null> {
    const ownerConv = await this.findByIdForUser(conversationId, userId);
    if (!ownerConv) {
      return null;
    }

    return this.prisma.message.findMany({
      where: { conversationId: ownerConv.id },
      orderBy: { sequenceNumber: "asc" },
    });
  }

  async listMessagesAfterSequence(
    conversationId: string,
    userId: string,
    afterSequenceNumber: number
  ): Promise<MessageRecord[] | null> {
    if (!Number.isInteger(afterSequenceNumber) || afterSequenceNumber < 0) {
      throw new Error("afterSequenceNumber must be a non-negative integer.");
    }

    const ownerConv = await this.findByIdForUser(conversationId, userId);
    if (!ownerConv) {
      return null;
    }

    return this.prisma.message.findMany({
      where: {
        conversationId: ownerConv.id,
        sequenceNumber: { gt: afterSequenceNumber },
      },
      orderBy: { sequenceNumber: "asc" },
    });
  }

  async findMessageByIdForConversation(
    messageId: string,
    conversationId: string,
    userId: string
  ): Promise<MessageRecord | null> {
    if (!isValidUuid(messageId)) {
      return null;
    }

    const ownerConv = await this.findByIdForUser(conversationId, userId);
    if (!ownerConv) {
      return null;
    }

    return this.prisma.message.findFirst({
      where: {
        id: messageId.trim(),
        conversationId: ownerConv.id,
      },
    });
  }

  async listLatestMessages(
    conversationId: string,
    userId: string,
    options: ListLatestMessagesOptions = {}
  ): Promise<MessageRecord[] | null> {
    const ownerConv = await this.findByIdForUser(conversationId, userId);
    if (!ownerConv) {
      return null;
    }

    const take = clampLimit(options.limit);
    const descending = await this.prisma.message.findMany({
      where: { conversationId: ownerConv.id },
      orderBy: { sequenceNumber: "desc" },
      take,
    });

    return descending.reverse();
  }

  async getMaxSequenceNumber(
    conversationId: string,
    userId: string
  ): Promise<number | null> {
    const ownerConv = await this.findByIdForUser(conversationId, userId);
    if (!ownerConv) {
      return null;
    }

    const agg = await this.prisma.message.aggregate({
      where: { conversationId: ownerConv.id },
      _max: { sequenceNumber: true },
    });

    return agg._max.sequenceNumber ?? 0;
  }

  async claimConversation(
    input: ClaimConversationInput
  ): Promise<ClaimConversationResult> {
    if (!isValidUuid(input.conversationId) || !isValidUuid(input.userId)) {
      throw new ConversationNotFoundError();
    }
    if (!isValidUuid(input.requestId)) {
      throw new Error("Invalid requestId UUID.");
    }

    const cleanConversationId = input.conversationId.trim();
    const cleanUserId = input.userId.trim();
    const cleanRequestId = input.requestId.trim();
    const lockTimeoutMinutes = this.resolveLockTimeoutMinutes();

    return this.prisma.$transaction(async (tx) => {
      const lockedRows = await tx.$queryRaw<
        Array<{
          id: string;
          active_request_id: string | null;
          processing_heartbeat_at: Date | null;
          is_active_lease: boolean;
        }>
      >`
        SELECT
          id,
          active_request_id,
          processing_heartbeat_at,
          (
            active_request_id IS NOT NULL
            AND processing_heartbeat_at IS NOT NULL
            AND processing_heartbeat_at >= NOW() - make_interval(mins => ${lockTimeoutMinutes}::int)
          ) AS is_active_lease
        FROM conversations
        WHERE id = ${cleanConversationId}::uuid
          AND user_id = ${cleanUserId}::uuid
        FOR UPDATE
      `;

      if (lockedRows.length === 0) {
        throw new ConversationNotFoundError();
      }

      const current = lockedRows[0];
      if (current.is_active_lease) {
        throw new ConversationConflictError(
          "Conversation is currently processing another request.",
          current.active_request_id
        );
      }

      let recoveredFromRequestId: string | null = null;
      let recoveredMessageCount = 0;

      if (current.active_request_id !== null) {
        recoveredFromRequestId = current.active_request_id;
        recoveredMessageCount = await tx.$executeRaw`
          UPDATE messages
          SET turn_status = ${TURN_STATUSES.FAILED}
          WHERE conversation_id = ${cleanConversationId}::uuid
            AND request_id = ${recoveredFromRequestId}::uuid
            AND role = ${MESSAGE_ROLES.USER}
            AND turn_status = ${TURN_STATUSES.PROCESSING}
        `;
      }

      await tx.$executeRaw`
        UPDATE conversations
        SET active_request_id = ${cleanRequestId}::uuid,
            processing_heartbeat_at = NOW(),
            updated_at = NOW()
        WHERE id = ${cleanConversationId}::uuid
          AND user_id = ${cleanUserId}::uuid
      `;

      const updatedConversation = await tx.conversation.findFirst({
        where: { id: cleanConversationId, userId: cleanUserId },
      });
      if (!updatedConversation) {
        throw new ConversationNotFoundError();
      }

      return {
        conversation: updatedConversation,
        recoveredFromRequestId,
        recoveredMessageCount: Number(recoveredMessageCount),
      };
    });
  }

  async renewHeartbeat(input: HeartbeatInput): Promise<boolean> {
    if (
      !isValidUuid(input.conversationId) ||
      !isValidUuid(input.userId) ||
      !isValidUuid(input.requestId)
    ) {
      return false;
    }

    const updatedCount = await this.prisma.$executeRaw`
      UPDATE conversations
      SET processing_heartbeat_at = NOW(),
          updated_at = NOW()
      WHERE id = ${input.conversationId.trim()}::uuid
        AND user_id = ${input.userId.trim()}::uuid
        AND active_request_id = ${input.requestId.trim()}::uuid
    `;

    return Number(updatedCount) === 1;
  }

  async persistFencedUserMessage(
    input: PersistFencedUserMessageInput
  ): Promise<MessageRecord> {
    if (!isValidUuid(input.conversationId) || !isValidUuid(input.userId)) {
      throw new ConversationNotFoundError();
    }
    if (!isValidUuid(input.requestId)) {
      throw new Error("Invalid requestId UUID.");
    }

    const cleanConversationId = input.conversationId.trim();
    const cleanUserId = input.userId.trim();
    const cleanRequestId = input.requestId.trim();

    try {
      return await this.prisma.$transaction(async (tx) => {
        const lockedRows = await tx.$queryRaw<
          Array<{ id: string; active_request_id: string | null }>
        >`
          SELECT id, active_request_id
          FROM conversations
          WHERE id = ${cleanConversationId}::uuid
            AND user_id = ${cleanUserId}::uuid
          FOR UPDATE
        `;

        if (lockedRows.length === 0) {
          throw new ConversationNotFoundError();
        }
        if (lockedRows[0].active_request_id !== cleanRequestId) {
          throw new ConversationLockLostError();
        }

        const maxRows = await tx.$queryRaw<Array<{ max_seq: number | null }>>`
          SELECT MAX(sequence_number)::int AS max_seq
          FROM messages
          WHERE conversation_id = ${cleanConversationId}::uuid
        `;
        const nextSequenceNumber = (maxRows[0]?.max_seq ?? 0) + 1;

        const message = await tx.message.create({
          data: {
            conversationId: cleanConversationId,
            role: MESSAGE_ROLES.USER,
            content: input.content,
            sequenceNumber: nextSequenceNumber,
            turnStatus: TURN_STATUSES.PROCESSING,
            requestId: cleanRequestId,
          },
        });

        await tx.$executeRaw`
          UPDATE conversations
          SET updated_at = NOW()
          WHERE id = ${cleanConversationId}::uuid
            AND user_id = ${cleanUserId}::uuid
            AND active_request_id = ${cleanRequestId}::uuid
        `;

        return message;
      });
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        throw new SequenceAllocationConflictError();
      }
      throw err;
    }
  }

  async markUserMessageFailedIfFenced(
    input: MarkUserMessageFailedInput
  ): Promise<MarkUserMessageFailedResult> {
    if (!isValidUuid(input.conversationId) || !isValidUuid(input.userId)) {
      throw new ConversationNotFoundError();
    }
    if (!isValidUuid(input.requestId)) {
      throw new Error("Invalid requestId UUID.");
    }
    if (!isValidUuid(input.messageId)) {
      throw new Error("Invalid messageId UUID.");
    }

    const cleanConversationId = input.conversationId.trim();
    const cleanUserId = input.userId.trim();
    const cleanRequestId = input.requestId.trim();
    const cleanMessageId = input.messageId.trim();

    return this.prisma.$transaction(async (tx) => {
      const lockedRows = await tx.$queryRaw<
        Array<{ id: string; active_request_id: string | null }>
      >`
        SELECT id, active_request_id
        FROM conversations
        WHERE id = ${cleanConversationId}::uuid
          AND user_id = ${cleanUserId}::uuid
        FOR UPDATE
      `;

      if (lockedRows.length === 0) {
        throw new ConversationNotFoundError();
      }
      if (lockedRows[0].active_request_id !== cleanRequestId) {
        throw new ConversationLockLostError();
      }

      const updatedCount = await tx.$executeRaw`
        UPDATE messages
        SET turn_status = ${TURN_STATUSES.FAILED}
        WHERE id = ${cleanMessageId}::uuid
          AND conversation_id = ${cleanConversationId}::uuid
          AND request_id = ${cleanRequestId}::uuid
          AND role = ${MESSAGE_ROLES.USER}
          AND turn_status = ${TURN_STATUSES.PROCESSING}
      `;

      const updated = Number(updatedCount) === 1;
      if (updated) {
        await tx.$executeRaw`
          UPDATE conversations
          SET updated_at = NOW()
          WHERE id = ${cleanConversationId}::uuid
            AND user_id = ${cleanUserId}::uuid
            AND active_request_id = ${cleanRequestId}::uuid
        `;
      }

      return { updated };
    });
  }

  async persistFencedAssistantMessage(
    input: PersistFencedAssistantMessageInput
  ): Promise<MessageRecord> {
    if (!isValidUuid(input.conversationId) || !isValidUuid(input.userId)) {
      throw new ConversationNotFoundError();
    }
    if (!isValidUuid(input.requestId)) {
      throw new Error("Invalid requestId UUID.");
    }
    if (input.replyToMessageId !== undefined && input.replyToMessageId !== null) {
      if (!isValidUuid(input.replyToMessageId)) {
        throw new Error("Invalid replyToMessageId UUID.");
      }
    }

    const cleanConversationId = input.conversationId.trim();
    const cleanUserId = input.userId.trim();
    const cleanRequestId = input.requestId.trim();
    const cleanReplyToMessageId =
      input.replyToMessageId !== undefined && input.replyToMessageId !== null
        ? input.replyToMessageId.trim()
        : null;

    try {
      return await this.prisma.$transaction(async (tx) => {
        const lockedRows = await tx.$queryRaw<
          Array<{ id: string; active_request_id: string | null }>
        >`
          SELECT id, active_request_id
          FROM conversations
          WHERE id = ${cleanConversationId}::uuid
            AND user_id = ${cleanUserId}::uuid
          FOR UPDATE
        `;

        if (lockedRows.length === 0) {
          throw new ConversationNotFoundError();
        }
        if (lockedRows[0].active_request_id !== cleanRequestId) {
          throw new ConversationLockLostError();
        }

        if (cleanReplyToMessageId) {
          const replyTarget = await tx.message.findFirst({
            where: {
              id: cleanReplyToMessageId,
              conversationId: cleanConversationId,
              requestId: cleanRequestId,
              role: MESSAGE_ROLES.USER,
            },
            select: { id: true, turnStatus: true },
          });

          if (!replyTarget) {
            throw new InvalidReplyReferenceError();
          }
          if (
            input.markReplyCompleted &&
            replyTarget.turnStatus !== TURN_STATUSES.PROCESSING
          ) {
            throw new InvalidReplyReferenceError(
              "Cannot mark reply target completed because it is not in processing status."
            );
          }
        }

        const maxRows = await tx.$queryRaw<Array<{ max_seq: number | null }>>`
          SELECT MAX(sequence_number)::int AS max_seq
          FROM messages
          WHERE conversation_id = ${cleanConversationId}::uuid
        `;
        const nextSequenceNumber = (maxRows[0]?.max_seq ?? 0) + 1;

        const message = await tx.message.create({
          data: {
            conversationId: cleanConversationId,
            role: MESSAGE_ROLES.ASSISTANT,
            content: input.content,
            citationsJson:
              input.citationsJson === null
                ? Prisma.JsonNull
                : input.citationsJson ?? undefined,
            status: input.status ?? null,
            sequenceNumber: nextSequenceNumber,
            turnStatus: input.turnStatus,
            requestId: cleanRequestId,
            replyToMessageId: cleanReplyToMessageId,
          },
        });

        if (input.markReplyCompleted && cleanReplyToMessageId) {
          const completedCount = await tx.$executeRaw`
            UPDATE messages
            SET turn_status = ${TURN_STATUSES.COMPLETED}
            WHERE id = ${cleanReplyToMessageId}::uuid
              AND conversation_id = ${cleanConversationId}::uuid
              AND request_id = ${cleanRequestId}::uuid
              AND role = ${MESSAGE_ROLES.USER}
              AND turn_status = ${TURN_STATUSES.PROCESSING}
          `;
          if (Number(completedCount) !== 1) {
            throw new InvalidReplyReferenceError(
              "Expected exactly one processing user message to be marked completed."
            );
          }
        }

        await tx.$executeRaw`
          UPDATE conversations
          SET updated_at = NOW()
          WHERE id = ${cleanConversationId}::uuid
            AND user_id = ${cleanUserId}::uuid
            AND active_request_id = ${cleanRequestId}::uuid
        `;

        return message;
      });
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        throw new SequenceAllocationConflictError();
      }
      throw err;
    }
  }

  async updateSummaryIfFenced(
    input: UpdateFencedSummaryInput
  ): Promise<ConversationRecord> {
    if (!isValidUuid(input.conversationId) || !isValidUuid(input.userId)) {
      throw new ConversationNotFoundError();
    }
    if (!isValidUuid(input.requestId)) {
      throw new Error("Invalid requestId UUID.");
    }
    if (!isValidUuid(input.summarizedUntilMessageId)) {
      throw new Error("Invalid summarizedUntilMessageId UUID.");
    }

    const cleanConversationId = input.conversationId.trim();
    const cleanUserId = input.userId.trim();
    const cleanRequestId = input.requestId.trim();
    const cleanWatermarkId = input.summarizedUntilMessageId.trim();

    return this.prisma.$transaction(async (tx) => {
      const lockedRows = await tx.$queryRaw<
        Array<{ id: string; active_request_id: string | null }>
      >`
        SELECT id, active_request_id
        FROM conversations
        WHERE id = ${cleanConversationId}::uuid
          AND user_id = ${cleanUserId}::uuid
        FOR UPDATE
      `;

      if (lockedRows.length === 0) {
        throw new ConversationNotFoundError();
      }
      if (lockedRows[0].active_request_id !== cleanRequestId) {
        throw new ConversationLockLostError();
      }

      const watermarkMessage = await tx.message.findFirst({
        where: {
          id: cleanWatermarkId,
          conversationId: cleanConversationId,
        },
        select: { id: true },
      });
      if (!watermarkMessage) {
        throw new Error(
          "Summary watermark message does not belong to conversation."
        );
      }

      await tx.$executeRaw`
        UPDATE conversations
        SET summary_text = ${input.summaryText},
            summarized_until_message_id = ${cleanWatermarkId}::uuid,
            updated_at = NOW()
        WHERE id = ${cleanConversationId}::uuid
          AND user_id = ${cleanUserId}::uuid
          AND active_request_id = ${cleanRequestId}::uuid
      `;

      const updatedConversation = await tx.conversation.findFirst({
        where: { id: cleanConversationId, userId: cleanUserId },
      });
      if (!updatedConversation) {
        throw new ConversationNotFoundError();
      }

      return updatedConversation;
    });
  }

  async releaseConversationClaim(input: ReleaseClaimInput): Promise<boolean> {
    if (
      !isValidUuid(input.conversationId) ||
      !isValidUuid(input.userId) ||
      !isValidUuid(input.requestId)
    ) {
      return false;
    }

    const updatedCount = await this.prisma.$executeRaw`
      UPDATE conversations
      SET active_request_id = NULL,
          processing_heartbeat_at = NULL,
          updated_at = NOW()
      WHERE id = ${input.conversationId.trim()}::uuid
        AND user_id = ${input.userId.trim()}::uuid
        AND active_request_id = ${input.requestId.trim()}::uuid
    `;

    return Number(updatedCount) === 1;
  }
}
