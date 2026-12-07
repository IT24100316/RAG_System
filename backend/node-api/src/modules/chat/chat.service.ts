import {
  createPythonAiClient,
  type PythonAiClient,
} from "../../lib/pythonAiClient";
import { AppError } from "../../middleware/errorHandler";
import { queryRequestSchema, type ChatQueryResponse } from "./query.schemas";

export const DEFAULT_CHAT_QUERY_TIMEOUT_MS = 60_000;

export interface ChatServiceOptions {
  pythonAiClient?: PythonAiClient;
  resolvePythonAiClient?: () => PythonAiClient;
  timeoutMs?: number;
}

export class ChatService {
  private readonly pythonAiClient?: PythonAiClient;
  private readonly resolvePythonAiClient: () => PythonAiClient;
  private readonly timeoutMs: number;

  constructor(options: ChatServiceOptions = {}) {
    this.pythonAiClient = options.pythonAiClient;
    this.resolvePythonAiClient =
      options.resolvePythonAiClient ?? (() => createPythonAiClient());
    this.timeoutMs = options.timeoutMs ?? DEFAULT_CHAT_QUERY_TIMEOUT_MS;
  }

  private getPythonClient(): PythonAiClient {
    return this.pythonAiClient ?? this.resolvePythonAiClient();
  }

  /**
   * Validate question payload and forward Basic RAG query to Python POST /internal/chat/query.
   */
  async query(rawInput: unknown): Promise<ChatQueryResponse> {
    const parsed = queryRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      const message =
        parsed.error.issues[0]?.message || "Invalid chat query payload.";
      throw new AppError(message, 422);
    }

    const client = this.getPythonClient();
    return client.request<ChatQueryResponse>("/internal/chat/query", {
      method: "POST",
      body: { question: parsed.data.question },
      timeoutMs: this.timeoutMs,
    });
  }
}
