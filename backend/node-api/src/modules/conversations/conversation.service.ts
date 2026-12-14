import crypto from "node:crypto";
import type { Prisma } from "@prisma/client";

import { createPythonAiClient, type PythonAiClient } from "../../lib/pythonAiClient";
import { AppError } from "../../middleware/errorHandler";
import { isValidUuid } from "../auth/jwt.service";
import type { AgentQueryResponse } from "../chat/query.schemas";
import { PrismaConversationRepository } from "./conversation.repository";
import {
  conversationIdParamSchema,
  createConversationSchema,
  listConversationsQuerySchema,
  sendMessageSchema,
  updateConversationTitleSchema,
} from "./conversation.schemas";
import {
  ConversationConflictError,
  ConversationLockLostError,
  ConversationNotFoundError,
  TURN_STATUSES,
  type ConversationRecord,
  type ConversationRepository,
  type MessageRecord,
} from "./conversation.types";
import { MemoryService } from "./memory.service";
import { SummaryService } from "./summary.service";

/**
 * Public API DTO for a conversation.
 * Explicitly excludes internal concurrency/ownership/memory fields
 * (activeRequestId, processingHeartbeatAt, userId, summaryText, summarizedUntilMessageId).
 */
export interface ConversationDto {
  id: string;
  title: string;
  created_at: string;
  updated_at: string;
}

/**
 * Public API DTO for a message.
 * Explicitly excludes internal concurrency fields (requestId).
 */
export interface MessageDto {
  id: string;
  conversation_id: string;
  role: string;
  content: string;
  citations: Prisma.JsonValue | null;
  status: string | null;
  sequence_number: number;
  turn_status: string;
  reply_to_message_id: string | null;
  created_at: string;
}

export interface ConversationListResponse {
  conversations: ConversationDto[];
  total: number;
  limit: number;
  offset: number;
}

export interface ConversationDetailResponse {
  conversation: ConversationDto;
  messages: MessageDto[];
}

export interface DeleteConversationResponse {
  deleted: true;
  conversation_id: string;
}

export interface SendMessageResponse {
  user_message: MessageDto;
  assistant_message: MessageDto;
  agent_response: AgentQueryResponse;
}

const DEFAULT_FALLBACK_ASSISTANT_CONTENT =
  "I could not generate a response for that request. Please try again.";
const DEFAULT_LOCK_TIMEOUT_MINUTES = 5;
const DEFAULT_HEARTBEAT_CLEANUP_TIMEOUT_MS = 5_000;

function deriveAssistantContent(agentResponse: AgentQueryResponse): string {
  const candidates = [
    agentResponse.answer,
    agentResponse.clarification_question,
    agentResponse.reason,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string") {
      const trimmed = candidate.trim();
      if (trimmed.length > 0) {
        return trimmed;
      }
    }
  }
  return DEFAULT_FALLBACK_ASSISTANT_CONTENT;
}

export function toConversationDto(record: ConversationRecord): ConversationDto {
  return {
    id: record.id,
    title: record.title,
    created_at: record.createdAt.toISOString(),
    updated_at: record.updatedAt.toISOString(),
  };
}

export function toMessageDto(record: MessageRecord): MessageDto {
  return {
    id: record.id,
    conversation_id: record.conversationId,
    role: record.role,
    content: record.content,
    citations: record.citationsJson,
    status: record.status,
    sequence_number: record.sequenceNumber,
    turn_status: record.turnStatus,
    reply_to_message_id: record.replyToMessageId,
    created_at: record.createdAt.toISOString(),
  };
}

export interface ConversationServiceOptions {
  conversationRepository?: ConversationRepository;
  memoryService?: MemoryService;
  summaryService?: SummaryService;
  pythonAiClient?: PythonAiClient;
  resolvePythonAiClient?: () => PythonAiClient;
  lockTimeoutMinutes?: number;
  heartbeatIntervalMs?: number;
  heartbeatCleanupTimeoutMs?: number;
  generateRequestId?: () => string;
}

export class ConversationService {
  private readonly conversationRepository: ConversationRepository;
  private readonly memoryService: MemoryService;
  private readonly summaryService: SummaryService;
  private readonly pythonAiClient?: PythonAiClient;
  private readonly resolvePythonAiClient: () => PythonAiClient;
  private readonly heartbeatIntervalMs: number;
  private readonly heartbeatCleanupTimeoutMs: number;
  private readonly generateRequestId: () => string;

  constructor(options: ConversationServiceOptions = {}) {
    this.conversationRepository =
      options.conversationRepository ?? new PrismaConversationRepository();
    this.memoryService =
      options.memoryService ??
      new MemoryService({
        conversationRepository: this.conversationRepository,
      });
    this.pythonAiClient = options.pythonAiClient;
    this.resolvePythonAiClient =
      options.resolvePythonAiClient ?? (() => createPythonAiClient());
    this.summaryService =
      options.summaryService ??
      new SummaryService({
        conversationRepository: this.conversationRepository,
        memoryService: this.memoryService,
        pythonAiClient: this.pythonAiClient,
        resolvePythonAiClient: this.resolvePythonAiClient,
      });
    const lockTimeoutMinutes =
      options.lockTimeoutMinutes ?? DEFAULT_LOCK_TIMEOUT_MINUTES;
    this.heartbeatIntervalMs =
      options.heartbeatIntervalMs ??
      Math.max(1_000, Math.floor((lockTimeoutMinutes * 60_000) / 3));
    this.heartbeatCleanupTimeoutMs =
      options.heartbeatCleanupTimeoutMs ?? DEFAULT_HEARTBEAT_CLEANUP_TIMEOUT_MS;
    this.generateRequestId =
      options.generateRequestId ?? (() => crypto.randomUUID());
  }

  private getPythonClient(): PythonAiClient {
    return this.pythonAiClient ?? this.resolvePythonAiClient();
  }

  private assertAuthenticatedUserId(userId: string): string {
    if (!isValidUuid(userId)) {
      throw new AppError("Not authenticated.", 401);
    }
    return userId.trim();
  }

  private parseConversationId(rawConversationId: unknown): string {
    const parsed = conversationIdParamSchema.safeParse(rawConversationId);
    if (!parsed.success) {
      throw new AppError(
        parsed.error.issues[0]?.message || "Invalid conversation ID format.",
        422
      );
    }
    return parsed.data;
  }

  private mapRepositoryError(err: unknown): never {
    if (err instanceof ConversationNotFoundError) {
      throw new AppError("Conversation not found.", 404);
    }
    if (
      err instanceof ConversationConflictError ||
      err instanceof ConversationLockLostError
    ) {
      throw new AppError(err.message, 409);
    }
    throw err;
  }

  async createConversation(
    userId: string,
    rawInput: unknown = {}
  ): Promise<ConversationDto> {
    const cleanUserId = this.assertAuthenticatedUserId(userId);
    const parsed = createConversationSchema.safeParse(rawInput ?? {});
    if (!parsed.success) {
      throw new AppError(
        parsed.error.issues[0]?.message || "Invalid conversation payload.",
        422
      );
    }

    const created = await this.conversationRepository.createConversation({
      userId: cleanUserId,
      title: parsed.data.title,
    });
    return toConversationDto(created);
  }

  async listConversations(
    userId: string,
    rawQuery: unknown = {}
  ): Promise<ConversationListResponse> {
    const cleanUserId = this.assertAuthenticatedUserId(userId);
    const parsed = listConversationsQuerySchema.safeParse(rawQuery ?? {});
    if (!parsed.success) {
      throw new AppError(
        parsed.error.issues[0]?.message || "Invalid pagination query parameters.",
        422
      );
    }

    const { limit, offset } = parsed.data;
    const result = await this.conversationRepository.listByUser(cleanUserId, {
      limit,
      offset,
    });

    return {
      conversations: result.conversations.map(toConversationDto),
      total: result.total,
      limit,
      offset,
    };
  }

  async getConversationWithMessages(
    userId: string,
    rawConversationId: unknown
  ): Promise<ConversationDetailResponse> {
    const cleanUserId = this.assertAuthenticatedUserId(userId);
    const conversationId = this.parseConversationId(rawConversationId);

    const conversation = await this.conversationRepository.findByIdForUser(
      conversationId,
      cleanUserId
    );
    if (!conversation) {
      throw new AppError("Conversation not found.", 404);
    }

    const messages =
      await this.conversationRepository.listMessagesForConversation(
        conversationId,
        cleanUserId
      );
    if (!messages) {
      throw new AppError("Conversation not found.", 404);
    }

    return {
      conversation: toConversationDto(conversation),
      messages: messages.map(toMessageDto),
    };
  }

  async updateConversationTitle(
    userId: string,
    rawConversationId: unknown,
    rawInput: unknown
  ): Promise<ConversationDto> {
    const cleanUserId = this.assertAuthenticatedUserId(userId);
    const conversationId = this.parseConversationId(rawConversationId);

    const parsed = updateConversationTitleSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new AppError(
        parsed.error.issues[0]?.message || "Invalid title payload.",
        422
      );
    }

    try {
      const updated = await this.conversationRepository.updateTitleForUser(
        conversationId,
        cleanUserId,
        parsed.data.title
      );
      if (!updated) {
        throw new AppError("Conversation not found.", 404);
      }
      return toConversationDto(updated);
    } catch (err) {
      this.mapRepositoryError(err);
    }
  }

  async deleteConversation(
    userId: string,
    rawConversationId: unknown
  ): Promise<DeleteConversationResponse> {
    const cleanUserId = this.assertAuthenticatedUserId(userId);
    const conversationId = this.parseConversationId(rawConversationId);

    try {
      const deleted = await this.conversationRepository.deleteForUser(
        conversationId,
        cleanUserId
      );
      if (!deleted) {
        throw new AppError("Conversation not found.", 404);
      }
      return {
        deleted: true,
        conversation_id: conversationId,
      };
    } catch (err) {
      this.mapRepositoryError(err);
    }
  }

  async sendMessage(
    userId: string,
    rawConversationId: unknown,
    rawInput: unknown
  ): Promise<SendMessageResponse> {
    const cleanUserId = this.assertAuthenticatedUserId(userId);
    const conversationId = this.parseConversationId(rawConversationId);

    const parsed = sendMessageSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new AppError(
        parsed.error.issues[0]?.message || "Invalid message payload.",
        422
      );
    }

    const requestId = this.generateRequestId();
    try {
      await this.conversationRepository.claimConversation({
        conversationId,
        userId: cleanUserId,
        requestId,
      });
    } catch (err) {
      this.mapRepositoryError(err);
    }

    let userMessage: MessageRecord | null = null;
    let claimLost = false;
    let heartbeatStopped = false;
    let heartbeatInFlight = false;
    let inFlightHeartbeat: Promise<void> | null = null;
    let heartbeatTimer: ReturnType<typeof setInterval> | undefined;

    const stopHeartbeatScheduling = (): void => {
      heartbeatStopped = true;
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = undefined;
      }
    };

    const stopAndAwaitHeartbeat = async (): Promise<void> => {
      stopHeartbeatScheduling();
      const pending = inFlightHeartbeat;
      if (!pending) {
        return;
      }
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          pending,
          new Promise<void>((resolve) => {
            timeoutHandle = setTimeout(resolve, this.heartbeatCleanupTimeoutMs);
            timeoutHandle.unref?.();
          }),
        ]);
      } finally {
        if (timeoutHandle) {
          clearTimeout(timeoutHandle);
        }
      }
    };

    try {
      userMessage = await this.conversationRepository.persistFencedUserMessage({
        conversationId,
        userId: cleanUserId,
        requestId,
        content: parsed.data.content,
      });

      const memoryContext = await this.memoryService.buildContext({
        conversationId,
        userId: cleanUserId,
      });

      heartbeatTimer = setInterval(() => {
        if (heartbeatStopped || heartbeatInFlight || claimLost) {
          return;
        }
        heartbeatInFlight = true;
        const currentHeartbeat = this.conversationRepository
          .renewHeartbeat({
            conversationId,
            userId: cleanUserId,
            requestId,
          })
          .then((renewed) => {
            if (!renewed) {
              claimLost = true;
              stopHeartbeatScheduling();
            }
          })
          .catch((hbErr: unknown) => {
            const msg = hbErr instanceof Error ? hbErr.message : "Heartbeat error";
            console.warn("Conversation heartbeat renewal failed:", msg);
          })
          .finally(() => {
            heartbeatInFlight = false;
            if (inFlightHeartbeat === currentHeartbeat) {
              inFlightHeartbeat = null;
            }
          });
        inFlightHeartbeat = currentHeartbeat;
      }, this.heartbeatIntervalMs);
      heartbeatTimer.unref?.();

      const agentResponse = await this.getPythonClient().queryAgent({
        question: parsed.data.content,
        conversationContext: {
          summaryText: memoryContext.summaryText,
          recentTurns: memoryContext.recentTurns,
        },
      });

      if (claimLost) {
        throw new ConversationLockLostError();
      }

      const assistantContent = deriveAssistantContent(agentResponse);
      const assistantMessage =
        await this.conversationRepository.persistFencedAssistantMessage({
          conversationId,
          userId: cleanUserId,
          requestId,
          content: assistantContent,
          citationsJson:
            agentResponse.citations as unknown as Prisma.InputJsonValue,
          status: agentResponse.status,
          turnStatus: TURN_STATUSES.COMPLETED,
          replyToMessageId: userMessage.id,
          markReplyCompleted: true,
        });

      const completedUserMessage: MessageRecord = {
        ...userMessage,
        turnStatus: TURN_STATUSES.COMPLETED,
      };

      // Best-effort rolling summary while claim is still active.
      try {
        await this.summaryService.generateAndPersistSummary({
          conversationId,
          userId: cleanUserId,
          requestId,
        });
      } catch (summaryErr) {
        if (
          summaryErr instanceof ConversationLockLostError ||
          summaryErr instanceof ConversationNotFoundError
        ) {
          throw summaryErr;
        }
        const msg =
          summaryErr instanceof Error
            ? summaryErr.message
            : "Unknown summary error";
        console.warn("Best-effort conversation summary failed:", msg);
      }

      return {
        user_message: toMessageDto(completedUserMessage),
        assistant_message: toMessageDto(assistantMessage),
        agent_response: agentResponse,
      };
    } catch (err) {
      await stopAndAwaitHeartbeat();
      if (
        userMessage &&
        !claimLost &&
        !(err instanceof ConversationLockLostError) &&
        !(err instanceof ConversationNotFoundError)
      ) {
        try {
          await this.conversationRepository.markUserMessageFailedIfFenced({
            conversationId,
            userId: cleanUserId,
            requestId,
            messageId: userMessage.id,
          });
        } catch (markErr) {
          if (
            markErr instanceof ConversationLockLostError ||
            markErr instanceof ConversationNotFoundError
          ) {
            return this.mapRepositoryError(markErr);
          }
          const msg =
            markErr instanceof Error
              ? markErr.message
              : "Failed to mark user message failed";
          console.warn("User message failure recovery error:", msg);
        }
      }
      if (claimLost && !(err instanceof ConversationLockLostError)) {
        throw new AppError(new ConversationLockLostError().message, 409);
      }
      return this.mapRepositoryError(err);
    } finally {
      await stopAndAwaitHeartbeat();
      try {
        await this.conversationRepository.releaseConversationClaim({
          conversationId,
          userId: cleanUserId,
          requestId,
        });
      } catch (releaseErr) {
        const msg =
          releaseErr instanceof Error
            ? releaseErr.message
            : "Failed to release claim";
        console.warn("Conversation claim release error:", msg);
      }
    }
  }
}
