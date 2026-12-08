import { getEnv } from "../../config/env";
import { AppError } from "../../middleware/errorHandler";
import { isValidUuid } from "../auth/jwt.service";
import { PrismaConversationRepository } from "./conversation.repository";
import { conversationIdParamSchema } from "./conversation.schemas";
import {
  MESSAGE_ROLES,
  TURN_STATUSES,
  type ConversationRepository,
  type MessageRecord,
} from "./conversation.types";

export interface BuildMemoryContextInput {
  conversationId: string;
  userId: string;
}

export interface MemoryTurn {
  userMessageId: string;
  userContent: string;
  userSequenceNumber: number;
  assistantMessageId: string;
  assistantContent: string;
  assistantSequenceNumber: number;
}

export interface ConversationMemoryContext {
  conversationId: string;
  summaryText: string | null;
  summarizedUntilMessageId: string | null;
  recentTurns: MemoryTurn[];
}

export interface SummarizableTurnsResult {
  conversationId: string;
  previousSummary: string | null;
  turnsToSummarize: MemoryTurn[];
  targetWatermarkMessageId: string | null;
  recentTurnsCount: number;
}

export interface MemoryServiceOptions {
  conversationRepository?: ConversationRepository;
  recentTurnsLimit?: number;
}

export class MemoryService {
  private readonly conversationRepository: ConversationRepository;
  private readonly recentTurnsLimitOverride?: number;

  constructor(options: MemoryServiceOptions = {}) {
    this.conversationRepository =
      options.conversationRepository ?? new PrismaConversationRepository();
    if (options.recentTurnsLimit !== undefined) {
      if (
        !Number.isInteger(options.recentTurnsLimit) ||
        options.recentTurnsLimit <= 0
      ) {
        throw new Error("recentTurnsLimit must be a positive integer.");
      }
      this.recentTurnsLimitOverride = options.recentTurnsLimit;
    }
  }

  private resolveRecentTurnsLimit(): number {
    if (this.recentTurnsLimitOverride !== undefined) {
      return this.recentTurnsLimitOverride;
    }
    return getEnv().MEMORY_RECENT_TURNS_LIMIT;
  }

  private pairCompletedTurns(
    rawMessages: MessageRecord[],
    conversationId: string
  ): MemoryTurn[] {
    const sortedMessages = [...rawMessages].sort(
      (a, b) => a.sequenceNumber - b.sequenceNumber
    );

    const completedUsersById = new Map<string, MessageRecord>();
    for (const msg of sortedMessages) {
      if (
        msg.conversationId === conversationId &&
        msg.role === MESSAGE_ROLES.USER &&
        msg.turnStatus === TURN_STATUSES.COMPLETED
      ) {
        completedUsersById.set(msg.id, msg);
      }
    }

    const pairedUserIds = new Set<string>();
    const completeTurns: MemoryTurn[] = [];

    for (const msg of sortedMessages) {
      if (
        msg.conversationId !== conversationId ||
        msg.role !== MESSAGE_ROLES.ASSISTANT ||
        msg.turnStatus !== TURN_STATUSES.COMPLETED ||
        msg.replyToMessageId === null
      ) {
        continue;
      }

      const userMsg = completedUsersById.get(msg.replyToMessageId);
      if (!userMsg) {
        continue;
      }
      if (pairedUserIds.has(userMsg.id)) {
        continue;
      }
      if (userMsg.sequenceNumber >= msg.sequenceNumber) {
        continue;
      }

      pairedUserIds.add(userMsg.id);
      completeTurns.push({
        userMessageId: userMsg.id,
        userContent: userMsg.content,
        userSequenceNumber: userMsg.sequenceNumber,
        assistantMessageId: msg.id,
        assistantContent: msg.content,
        assistantSequenceNumber: msg.sequenceNumber,
      });
    }

    completeTurns.sort((a, b) => a.userSequenceNumber - b.userSequenceNumber);
    return completeTurns;
  }

  private async loadCompleteTurnsAfterWatermark(
    input: BuildMemoryContextInput
  ): Promise<{
    conversationId: string;
    summaryText: string | null;
    summarizedUntilMessageId: string | null;
    completeTurns: MemoryTurn[];
  }> {
    if (!isValidUuid(input.userId)) {
      throw new AppError("Not authenticated.", 401);
    }
    const cleanUserId = input.userId.trim();

    const parsedConvId = conversationIdParamSchema.safeParse(
      input.conversationId
    );
    if (!parsedConvId.success) {
      throw new AppError(
        parsedConvId.error.issues[0]?.message ||
          "Invalid conversation ID format.",
        422
      );
    }
    const cleanConversationId = parsedConvId.data;

    const conversation = await this.conversationRepository.findByIdForUser(
      cleanConversationId,
      cleanUserId
    );
    if (!conversation) {
      throw new AppError("Conversation not found.", 404);
    }

    let afterSequenceNumber = 0;
    if (conversation.summarizedUntilMessageId !== null) {
      const watermarkMessage =
        await this.conversationRepository.findMessageByIdForConversation(
          conversation.summarizedUntilMessageId,
          cleanConversationId,
          cleanUserId
        );
      if (watermarkMessage && watermarkMessage.sequenceNumber >= 0) {
        afterSequenceNumber = watermarkMessage.sequenceNumber;
      }
    }

    const rawMessages =
      await this.conversationRepository.listMessagesAfterSequence(
        cleanConversationId,
        cleanUserId,
        afterSequenceNumber
      );
    if (rawMessages === null) {
      throw new AppError("Conversation not found.", 404);
    }

    const completeTurns = this.pairCompletedTurns(
      rawMessages,
      cleanConversationId
    );

    return {
      conversationId: cleanConversationId,
      summaryText: conversation.summaryText,
      summarizedUntilMessageId: conversation.summarizedUntilMessageId,
      completeTurns,
    };
  }

  async buildContext(
    input: BuildMemoryContextInput
  ): Promise<ConversationMemoryContext> {
    const loaded = await this.loadCompleteTurnsAfterWatermark(input);
    const limit = this.resolveRecentTurnsLimit();
    const recentTurns = loaded.completeTurns.slice(-limit);

    return {
      conversationId: loaded.conversationId,
      summaryText: loaded.summaryText,
      summarizedUntilMessageId: loaded.summarizedUntilMessageId,
      recentTurns,
    };
  }

  async getSummarizableTurns(
    input: BuildMemoryContextInput
  ): Promise<SummarizableTurnsResult> {
    const loaded = await this.loadCompleteTurnsAfterWatermark(input);
    const limit = this.resolveRecentTurnsLimit();

    if (loaded.completeTurns.length <= limit) {
      return {
        conversationId: loaded.conversationId,
        previousSummary: loaded.summaryText,
        turnsToSummarize: [],
        targetWatermarkMessageId: null,
        recentTurnsCount: loaded.completeTurns.length,
      };
    }

    const overflowCount = loaded.completeTurns.length - limit;
    const turnsToSummarize = loaded.completeTurns.slice(0, overflowCount);
    const lastSummarizableTurn = turnsToSummarize[turnsToSummarize.length - 1];

    return {
      conversationId: loaded.conversationId,
      previousSummary: loaded.summaryText,
      turnsToSummarize,
      targetWatermarkMessageId: lastSummarizableTurn.assistantMessageId,
      recentTurnsCount: limit,
    };
  }
}
