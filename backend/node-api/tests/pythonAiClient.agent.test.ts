import { describe, expect, it, vi } from "vitest";

import {
  DEFAULT_AGENT_QUERY_TIMEOUT_MS,
  PythonAiClient,
  PythonAiClientError,
} from "../src/lib/pythonAiClient";

const TEST_INTERNAL_KEY = "unit-test-only-internal-secret-key-never-expose-999";

function makeAnsweredPayload(overrides: Record<string, unknown> = {}) {
  return {
    status: "answered",
    original_question: "What are its assumptions?",
    final_query: "What are the assumptions of PCA?",
    answer: "PCA assumes linear relationships [lecture_4.pdf, Page 5].",
    citations: [
      {
        document_id: "11111111-1111-4111-8111-111111111111",
        filename: "lecture_4.pdf",
        page_number: 5,
        chunk_index: 1,
        score: 0.91,
        snippet: "PCA assumes linear relationships.",
      },
    ],
    clarification_question: null,
    reason: "Grounded and complete.",
    used_fallback: false,
    retrieved_chunks_count: 1,
    attempts_used: 1,
    ...overrides,
  };
}

describe("PythonAiClient.queryAgent()", () => {
  it("calls POST /internal/agent/query with X-Internal-API-Key, snake_case conversation_context, and no DB IDs", async () => {
    let capturedUrl = "";
    let capturedInit: RequestInit | undefined;

    const mockFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(url);
      capturedInit = init;
      return new Response(JSON.stringify(makeAnsweredPayload()), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const client = new PythonAiClient({
      baseUrl: "http://127.0.0.1:8001/",
      internalApiKey: TEST_INTERNAL_KEY,
      fetchImpl: mockFetch as unknown as typeof fetch,
    });

    const result = await client.queryAgent({
      question: "  What are its assumptions?  ",
      conversationContext: {
        summaryText: "Discussed PCA variance retention.",
        recentTurns: [
          {
            userContent: "What is PCA?",
            assistantContent: "PCA is Principal Component Analysis.",
          },
        ],
      },
    });

    expect(DEFAULT_AGENT_QUERY_TIMEOUT_MS).toBe(90_000);
    expect(capturedUrl).toBe("http://127.0.0.1:8001/internal/agent/query");
    expect(capturedInit?.method).toBe("POST");

    const headers = capturedInit?.headers as Record<string, string>;
    expect(headers["X-Internal-API-Key"]).toBe(TEST_INTERNAL_KEY);
    expect(headers["Content-Type"]).toBe("application/json");

    const sentBody = JSON.parse(String(capturedInit?.body));
    expect(sentBody).toEqual({
      question: "What are its assumptions?",
      conversation_context: {
        summary_text: "Discussed PCA variance retention.",
        recent_turns: [
          {
            user_content: "What is PCA?",
            assistant_content: "PCA is Principal Component Analysis.",
          },
        ],
      },
    });
    expect(result.status).toBe("answered");
    expect(result.final_query).toBe("What are the assumptions of PCA?");
    expect(result.citations).toHaveLength(1);
  });

  it("omits conversation_context when absent or null", async () => {
    const sentBodies: Array<Record<string, unknown>> = [];
    const mockFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      sentBodies.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify(makeAnsweredPayload()), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const client = new PythonAiClient({
      baseUrl: "http://127.0.0.1:8001",
      internalApiKey: TEST_INTERNAL_KEY,
      fetchImpl: mockFetch as unknown as typeof fetch,
    });

    await client.queryAgent({ question: "What is PCA?" });
    await client.queryAgent({ question: "What is PCA?", conversationContext: null });

    expect(sentBodies[0]).toEqual({ question: "What is PCA?" });
    expect("conversation_context" in sentBodies[0]).toBe(false);
    expect(sentBodies[1]).toEqual({ question: "What is PCA?" });
    expect("conversation_context" in sentBodies[1]).toBe(false);
  });

  it("accepts clarification_needed responses and rejects invalid agent response payloads", async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify(
            makeAnsweredPayload({
              status: "clarification_needed",
              final_query: null,
              answer: "",
              citations: [],
              clarification_question: "Which algorithm did you mean?",
              retrieved_chunks_count: 0,
              attempts_used: 0,
            })
          ),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            status: "unknown_status",
            original_question: "Q",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );

    const client = new PythonAiClient({
      baseUrl: "http://127.0.0.1:8001",
      internalApiKey: TEST_INTERNAL_KEY,
      fetchImpl: mockFetch as unknown as typeof fetch,
    });

    const clarification = await client.queryAgent({ question: "Explain it" });
    expect(clarification.status).toBe("clarification_needed");
    expect(clarification.clarification_question).toBe("Which algorithm did you mean?");

    await expect(client.queryAgent({ question: "Explain it" })).rejects.toMatchObject({
      name: "PythonAiClientError",
      statusCode: 502,
      code: "PYTHON_AI_INVALID_RESPONSE",
    });
  });

  it("rejects empty question locally with 422 and maps HTTP error with API key redaction", async () => {
    const mockFetch = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          detail: `Upstream failed with key ${TEST_INTERNAL_KEY}`,
        }),
        { status: 503, headers: { "Content-Type": "application/json" } }
      )
    );

    const client = new PythonAiClient({
      baseUrl: "http://127.0.0.1:8001",
      internalApiKey: TEST_INTERNAL_KEY,
      fetchImpl: mockFetch as unknown as typeof fetch,
    });

    await expect(client.queryAgent({ question: "   " })).rejects.toMatchObject({
      name: "PythonAiClientError",
      statusCode: 422,
      code: "PYTHON_AI_INVALID_REQUEST",
    });
    expect(mockFetch).not.toHaveBeenCalled();

    let caught: unknown;
    try {
      await client.queryAgent({ question: "What is PCA?" });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(PythonAiClientError);
    expect((caught as PythonAiClientError).statusCode).toBe(502);
    expect((caught as PythonAiClientError).code).toBe("PYTHON_AI_HTTP_ERROR");
    expect((caught as PythonAiClientError).message).not.toContain(TEST_INTERNAL_KEY);
    expect((caught as PythonAiClientError).message).toContain("[REDACTED]");
  });

  it("maps network unreachable (502) and timeout AbortError (504)", async () => {
    const abortErr = new Error("The operation was aborted.");
    abortErr.name = "AbortError";
    const mockFetch = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockRejectedValueOnce(abortErr);

    const client = new PythonAiClient({
      baseUrl: "http://127.0.0.1:8001",
      internalApiKey: TEST_INTERNAL_KEY,
      fetchImpl: mockFetch as unknown as typeof fetch,
    });

    await expect(client.queryAgent({ question: "What is PCA?" })).rejects.toMatchObject({
      name: "PythonAiClientError",
      statusCode: 502,
      code: "PYTHON_AI_UNREACHABLE",
    });

    await expect(
      client.queryAgent({ question: "What is PCA?" }, { timeoutMs: 50 })
    ).rejects.toMatchObject({
      name: "PythonAiClientError",
      statusCode: 504,
      code: "PYTHON_AI_TIMEOUT",
    });
  });
});
