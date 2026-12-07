import {
  createPythonAiClient,
  type PythonAiClient,
} from "../../lib/pythonAiClient";
import { AppError } from "../../middleware/errorHandler";
import { queryRequestSchema, type AgentQueryResponse } from "./query.schemas";

export const DEFAULT_AGENT_QUERY_TIMEOUT_MS = 90_000;

export interface AgentServiceOptions {
  pythonAiClient?: PythonAiClient;
  resolvePythonAiClient?: () => PythonAiClient;
  timeoutMs?: number;
}

export class AgentService {
  private readonly pythonAiClient?: PythonAiClient;
  private readonly resolvePythonAiClient: () => PythonAiClient;
  private readonly timeoutMs: number;

  constructor(options: AgentServiceOptions = {}) {
    this.pythonAiClient = options.pythonAiClient;
    this.resolvePythonAiClient =
      options.resolvePythonAiClient ?? (() => createPythonAiClient());
    this.timeoutMs = options.timeoutMs ?? DEFAULT_AGENT_QUERY_TIMEOUT_MS;
  }

  private getPythonClient(): PythonAiClient {
    return this.pythonAiClient ?? this.resolvePythonAiClient();
  }

  /**
   * Validate question payload and forward Agentic RAG query to Python POST /internal/agent/query.
   */
  async query(rawInput: unknown): Promise<AgentQueryResponse> {
    const parsed = queryRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      const message =
        parsed.error.issues[0]?.message || "Invalid agent query payload.";
      throw new AppError(message, 422);
    }

    const client = this.getPythonClient();
    return client.request<AgentQueryResponse>("/internal/agent/query", {
      method: "POST",
      body: { question: parsed.data.question },
      timeoutMs: this.timeoutMs,
    });
  }
}
