import type { AppEnv } from "../config/env";
import { getEnv } from "../config/env";
import { AppError } from "../middleware/errorHandler";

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

  public async request<T>(path: string, options: PythonAiRequestOptions = {}): Promise<T> {
    const normalizedPath = path.startsWith("/") ? path : `/${path}`;
    const url = `${this.baseUrl}${normalizedPath}`;
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    const headers = this.buildHeaders(options.headers);
    let bodyPayload: string | undefined;
    if (options.body !== undefined) {
      headers["Content-Type"] = headers["Content-Type"] ?? "application/json";
      bodyPayload = JSON.stringify(options.body);
    }

    try {
      const response = await this.fetchImpl(url, {
        method: options.method ?? "GET",
        headers,
        body: bodyPayload,
        signal: controller.signal,
      });

      const payload = await response.json().catch(() => null);
      if (!response.ok) {
        const detail =
          payload && typeof payload === "object" && "detail" in payload && typeof payload.detail === "string"
            ? payload.detail.replaceAll(this.internalApiKey, "[REDACTED]")
            : `Python AI service returned HTTP ${response.status}.`;
        throw new PythonAiClientError(detail, response.status >= 500 ? 502 : response.status, "PYTHON_AI_HTTP_ERROR");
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
