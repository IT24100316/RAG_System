import {
  createPythonAiClient,
  MAX_SUMMARY_TEXT_LENGTH,
  PythonAiClientError,
  type PythonAiClient,
} from "../../lib/pythonAiClient";
import { isValidUuid } from "../auth/jwt.service";
import { PrismaConversationRepository } from "./conversation.repository";
import type { ConversationRepository } from "./conversation.types";
import { MemoryService } from "./memory.service";

export interface GenerateAndPersistSummaryInput {
  conversationId: string;
  userId: string;
  requestId: string;
  timeoutMs?: number;
}

export type GenerateAndPersistSummaryResult =
  | {
      status: "skipped";
      reason: "no_summarizable_turns";
      conversationId: string;
      summaryText: string | null;
      summarizedUntilMessageId: string | null;
      summarizedTurnsCount: 0;
      recentTurnsCount: number;
    }
  | {
      status: "updated";
      conversationId: string;
      summaryText: string;
      summarizedUntilMessageId: string;
      summarizedTurnsCount: number;
      recentTurnsCount: number;
    };

export interface SummaryServiceOptions {
  conversationRepository?: ConversationRepository;
  memoryService?: MemoryService;
  pythonAiClient?: PythonAiClient;
  resolvePythonAiClient?: () => PythonAiClient;
}

export class SummaryService {
  private readonly conversationRepository: ConversationRepository;
  private readonly memoryService: MemoryService;
  private readonly pythonAiClient?: PythonAiClient;
  private readonly resolvePythonAiClient: () => PythonAiClient;

  constructor(options: SummaryServiceOptions = {}) {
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
  }

  private getPythonClient(): PythonAiClient {
    return this.pythonAiClient ?? this.resolvePythonAiClient();
  }

  async generateAndPersistSummary(
    input: GenerateAndPersistSummaryInput
  ): Promise<GenerateAndPersistSummaryResult> {
    if (!isValidUuid(input.requestId)) {
      throw new Error("Invalid requestId UUID.");
    }
    const cleanRequestId = input.requestId.trim();

    const selection = await this.memoryService.getSummarizableTurns({
      conversationId: input.conversationId,
      userId: input.userId,
    });

    if (
      selection.turnsToSummarize.length === 0 ||
      selection.targetWatermarkMessageId === null
    ) {
      return {
        status: "skipped",
        reason: "no_summarizable_turns",
        conversationId: selection.conversationId,
        summaryText: selection.previousSummary,
        summarizedUntilMessageId: null,
        summarizedTurnsCount: 0,
        recentTurnsCount: selection.recentTurnsCount,
      };
    }

    // Freeze exact selected turns and watermark before calling Python.
    const frozenTurns = selection.turnsToSummarize;
    const frozenWatermarkId = selection.targetWatermarkMessageId;

    const { summaryText } = await this.getPythonClient().summarizeConversation(
      {
        previousSummary: selection.previousSummary,
        turns: frozenTurns.map((turn) => ({
          userContent: turn.userContent,
          assistantContent: turn.assistantContent,
        })),
      },
      { timeoutMs: input.timeoutMs }
    );

    const cleanSummary = summaryText.trim();
    if (!cleanSummary || cleanSummary.length > MAX_SUMMARY_TEXT_LENGTH) {
      throw new PythonAiClientError(
        "Python AI service returned an invalid summary text.",
        502,
        "PYTHON_AI_INVALID_RESPONSE"
      );
    }

    const updatedConversation =
      await this.conversationRepository.updateSummaryIfFenced({
        conversationId: selection.conversationId,
        userId: input.userId.trim(),
        requestId: cleanRequestId,
        summaryText: cleanSummary,
        summarizedUntilMessageId: frozenWatermarkId,
      });

    return {
      status: "updated",
      conversationId: updatedConversation.id,
      summaryText: updatedConversation.summaryText ?? cleanSummary,
      summarizedUntilMessageId:
        updatedConversation.summarizedUntilMessageId ?? frozenWatermarkId,
      summarizedTurnsCount: frozenTurns.length,
      recentTurnsCount: selection.recentTurnsCount,
    };
  }
}
