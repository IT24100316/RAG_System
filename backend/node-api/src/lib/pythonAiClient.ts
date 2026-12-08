import { z } from "zod";
import type { AppEnv } from "../config/env";
import { getEnv } from "../config/env";
import { AppError } from "../middleware/errorHandler";
import type { AgentQueryResponse } from "../modules/chat/query.schemas";

export class PythonAiClientError extends AppError {
  public readonly code: string;

  constructor(message: string, statusCode = 502, code = "PYTHON_AI_ERROR") {
    super(message, statusCode);
    this.name = "PythonAiClientError";
    this.code = code;
  }
}

export interface PythonAiRequestOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  body?: unknown;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

export interface PythonAiMultipartFile {
  fieldName?: string;
  filename: string;
  content: Buffer | Uint8Array;
  contentType?: string;
}

export interface PythonAiMultipartOptions {
  method?: "POST" | "PUT" | "PATCH";
  file: PythonAiMultipartFile;
  fields?: Record<string, string>;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

export const MAX_SUMMARY_TEXT_LENGTH = 12_000;
export const DEFAULT_SUMMARIZE_TIMEOUT_MS = 60_000;
export const DEFAULT_AGENT_QUERY_TIMEOUT_MS = 90_000;

const agentCitationResponseSchema = z.object({
  document_id: z.string(),
  filename: z.string(),
  page_number: z.number().int(),
  chunk_index: z.number().int(),
  score: z.number(),
  snippet: z.string(),
});

const agentQueryResponseSchema = z.object({
  status: z.enum([
    "answered",
    "clarification_needed",
    "invalid_query",
    "abstained",
    "error",
  ]),
  original_question: z.string(),
  final_query: z.string().nullable(),
  answer: z.string(),
  citations: z.array(agentCitationResponseSchema),
  clarification_question: z.string().nullable(),
  reason: z.string().nullable(),
  used_fallback: z.boolean(),
  retrieved_chunks_count: z.number().int().nonnegative(),
  attempts_used: z.number().int().nonnegative(),
});

export interface AgentQueryTurnContext {
  userContent: string;
  assistantContent: string;
}

export interface AgentQueryConversationContext {
  summaryText: string | null;
  recentTurns: AgentQueryTurnContext[];
}

export interface QueryAgentRequest {
  question: string;
  conversationContext?: AgentQueryConversationContext | null;
}

export interface SummarizeConversationTurnInput {
  userContent: string;
  assistantContent: string;
}

export interface SummarizeConversationRequest {
  previousSummary: string | null;
  turns: SummarizeConversationTurnInput[];
}

export interface SummarizeConversationResponse {
  summaryText: string;
}

export interface PythonAiClientConfig {
  baseUrl: string;
  internalApiKey: string;
  defaultTimeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class PythonAiClient {
  private readonly baseUrl: string;
  private readonly internalApiKey: string;
  private readonly defaultTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(config: PythonAiClientConfig) {
    const cleanUrl = config.baseUrl.trim().replace(/\/+$/, "");
    const cleanKey = config.internalApiKey.trim();
    if (!cleanUrl) {
      throw new Error("PythonAiClient requires a non-empty baseUrl.");
    }
    if (!cleanKey) {
      throw new Error("PythonAiClient requires a non-empty internalApiKey.");
    }
    this.baseUrl = cleanUrl;
    this.internalApiKey = cleanKey;
    this.defaultTimeoutMs = config.defaultTimeoutMs ?? 30_000;
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  public getBaseUrl(): string {
    return this.baseUrl;
  }

  public getDefaultTimeoutMs(): number {
    return this.defaultTimeoutMs;
  }

  public hasApiKeyConfigured(): boolean {
    return this.internalApiKey.length > 0;
  }

  public buildHeaders(extraHeaders: Record<string, string> = {}): Record<string, string> {
    return {
      Accept: "application/json",
      ...extraHeaders,
      "X-Internal-API-Key": this.internalApiKey,
    };
  }

  private async executeRequest<T>(
    path: string,
    method: string,
    headers: Record<string, string>,
    body: BodyInit | undefined,
    timeoutMs: number
  ): Promise<T> {
    const normalizedPath = path.startsWith("/") ? path : `/${path}`;
    const url = `${this.baseUrl}${normalizedPath}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await this.fetchImpl(url, {
        method,
        headers,
        body,
        signal: controller.signal,
      });

      const payload = await response.json().catch(() => null);
      if (!response.ok) {
        const rawDetail =
          payload &&
          typeof payload === "object" &&
          "detail" in payload &&
          typeof payload.detail === "string"
            ? payload.detail
            : `Python AI service returned HTTP ${response.status}.`;
        const sanitizedDetail = rawDetail.replaceAll(this.internalApiKey, "[REDACTED]");
        throw new PythonAiClientError(
          sanitizedDetail,
          response.status >= 500 ? 502 : response.status,
          "PYTHON_AI_HTTP_ERROR"
        );
      }

      return payload as T;
    } catch (err) {
      if (err instanceof PythonAiClientError) {
        throw err;
      }
      if (err instanceof Error && err.name === "AbortError") {
        throw new PythonAiClientError(
          `Python AI service timed out after ${timeoutMs}ms.`,
          504,
          "PYTHON_AI_TIMEOUT"
        );
      }
      throw new PythonAiClientError(
        "Unable to reach Python AI service.",
        502,
        "PYTHON_AI_UNREACHABLE"
      );
    } finally {
      clearTimeout(timer);
    }
  }

  public async request<T>(path: string, options: PythonAiRequestOptions = {}): Promise<T> {
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const headers = this.buildHeaders(options.headers);
    let bodyPayload: string | undefined;
    if (options.body !== undefined) {
      headers["Content-Type"] = headers["Content-Type"] ?? "application/json";
      bodyPayload = JSON.stringify(options.body);
    }

    return this.executeRequest<T>(
      path,
      options.method ?? "GET",
      headers,
      bodyPayload,
      timeoutMs
    );
  }

  /**
   * Send a multipart/form-data request (e.g. PDF upload) to a Python internal endpoint.
   * Never sets Content-Type manually so fetch/undici generates the proper multipart boundary.
   */
  public async requestMultipart<T>(
    path: string,
    options: PythonAiMultipartOptions
  ): Promise<T> {
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const formData = new FormData();

    if (options.fields) {
      for (const [key, value] of Object.entries(options.fields)) {
        formData.append(key, value);
      }
    }

    const fieldName = options.file.fieldName ?? "file";
    const contentType = options.file.contentType ?? "application/pdf";
    const fileBlob = new Blob([new Uint8Array(options.file.content)], {
      type: contentType,
    });
    formData.append(fieldName, fileBlob, options.file.filename);

    const headers = this.buildHeaders(options.headers);
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === "content-type") {
        delete headers[key];
      }
    }

    return this.executeRequest<T>(
      path,
      options.method ?? "POST",
      headers,
      formData,
      timeoutMs
    );
  }

  /**
   * Call Python POST /internal/memory/summarize with snake_case payload (no DB/watermark IDs).
   */
  public async summarizeConversation(
    input: SummarizeConversationRequest,
    options: { timeoutMs?: number } = {}
  ): Promise<SummarizeConversationResponse> {
    if (!Array.isArray(input.turns) || input.turns.length === 0) {
      throw new PythonAiClientError(
        "At least one completed turn is required for summarization.",
        422,
        "PYTHON_AI_INVALID_REQUEST"
      );
    }

    const snakeCasePayload = {
      previous_summary: input.previousSummary ?? null,
      turns: input.turns.map((turn) => ({
        user_content: turn.userContent,
        assistant_content: turn.assistantContent,
      })),
    };

    const raw = await this.request<unknown>("/internal/memory/summarize", {
      method: "POST",
      body: snakeCasePayload,
      timeoutMs: options.timeoutMs ?? DEFAULT_SUMMARIZE_TIMEOUT_MS,
    });

    if (
      !raw ||
      typeof raw !== "object" ||
      !("summary_text" in raw) ||
      typeof (raw as { summary_text?: unknown }).summary_text !== "string"
    ) {
      throw new PythonAiClientError(
        "Python AI service returned an invalid summary response.",
        502,
        "PYTHON_AI_INVALID_RESPONSE"
      );
    }

    const summaryText = (raw as { summary_text: string }).summary_text.trim();
    if (!summaryText || summaryText.length > MAX_SUMMARY_TEXT_LENGTH) {
      throw new PythonAiClientError(
        "Python AI service returned an empty or oversized summary response.",
        502,
        "PYTHON_AI_INVALID_RESPONSE"
      );
    }

    return { summaryText };
  }

  /**
   * Call Python POST /internal/agent/query with optional snake_case conversation_context (no DB IDs).
   */
  public async queryAgent(
    input: QueryAgentRequest,
    options: { timeoutMs?: number } = {}
  ): Promise<AgentQueryResponse> {
    const cleanQuestion =
      typeof input.question === "string" ? input.question.trim() : "";
    if (!cleanQuestion || cleanQuestion.length > 2000) {
      throw new PythonAiClientError(
        "Question must be between 1 and 2000 non-whitespace characters.",
        422,
        "PYTHON_AI_INVALID_REQUEST"
      );
    }

    const body: Record<string, unknown> = {
      question: cleanQuestion,
    };

    if (input.conversationContext !== undefined && input.conversationContext !== null) {
      body.conversation_context = {
        summary_text: input.conversationContext.summaryText ?? null,
        recent_turns: input.conversationContext.recentTurns.map((turn) => ({
          user_content: turn.userContent,
          assistant_content: turn.assistantContent,
        })),
      };
    }

    const raw = await this.request<unknown>("/internal/agent/query", {
      method: "POST",
      body,
      timeoutMs: options.timeoutMs ?? DEFAULT_AGENT_QUERY_TIMEOUT_MS,
    });

    const parsed = agentQueryResponseSchema.safeParse(raw);
    if (!parsed.success) {
      throw new PythonAiClientError(
        "Python AI service returned an invalid agent response.",
        502,
        "PYTHON_AI_INVALID_RESPONSE"
      );
    }

    return parsed.data;
  }
}

export function createPythonAiClient(
  env?: Pick<AppEnv, "PYTHON_AI_BASE_URL" | "INTERNAL_API_KEY">,
  defaultTimeoutMs = 30_000
): PythonAiClient {
  const cfg = env ?? getEnv();
  return new PythonAiClient({
    baseUrl: cfg.PYTHON_AI_BASE_URL,
    internalApiKey: cfg.INTERNAL_API_KEY,
    defaultTimeoutMs,
  });
}
