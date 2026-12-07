import { describe, expect, it, vi } from "vitest";

import {
  PythonAiClient,
  PythonAiClientError,
} from "../src/lib/pythonAiClient";

const TEST_INTERNAL_KEY = "unit-test-only-internal-secret-key-never-expose-999";

describe("PythonAiClient multipart & JSON support", () => {
  it("constructs a multipart/form-data request with X-Internal-API-Key and auto-generated boundary", async () => {
    let capturedUrl = "";
    let capturedInit: RequestInit | undefined;
    let serializedContentType = "";
    let serializedBodyText = "";

    const mockFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(url);
      capturedInit = init;

      // Verify fetch/undici auto-generates multipart/form-data with boundary from FormData
      const probeRequest = new Request(capturedUrl, {
        method: init?.method,
        headers: init?.headers,
        body: init?.body,
      });
      serializedContentType = probeRequest.headers.get("content-type") ?? "";
      serializedBodyText = await probeRequest.text();

      return new Response(
        JSON.stringify({ id: "doc-123", filename: "lecture.pdf", status: "uploaded" }),
        { status: 201, headers: { "Content-Type": "application/json" } }
      );
    });

    const client = new PythonAiClient({
      baseUrl: "http://127.0.0.1:8001/",
      internalApiKey: TEST_INTERNAL_KEY,
      fetchImpl: mockFetch as unknown as typeof fetch,
    });

    const pdfBytes = Buffer.from("%PDF-1.4\nhello world%%EOF", "utf8");
    const result = await client.requestMultipart<{
      id: string;
      filename: string;
      status: string;
    }>("/internal/documents/upload", {
      file: {
        filename: "lecture.pdf",
        content: pdfBytes,
        contentType: "application/pdf",
      },
      fields: { source: "admin-portal" },
      // Even if a caller accidentally passes Content-Type, client must strip it
      headers: { "Content-Type": "application/json", "X-Request-Id": "req-1" },
    });

    expect(result).toEqual({
      id: "doc-123",
      filename: "lecture.pdf",
      status: "uploaded",
    });
    expect(capturedUrl).toBe("http://127.0.0.1:8001/internal/documents/upload");
    expect(capturedInit?.method).toBe("POST");
    expect(capturedInit?.body).toBeInstanceOf(FormData);

    const headers = capturedInit?.headers as Record<string, string>;
    expect(headers["X-Internal-API-Key"]).toBe(TEST_INTERNAL_KEY);
    expect(headers["X-Request-Id"]).toBe("req-1");
    expect(headers["Content-Type"]).toBeUndefined();
    expect(headers["content-type"]).toBeUndefined();

    expect(serializedContentType).toMatch(/^multipart\/form-data;\s*boundary=/i);
    expect(serializedBodyText).toContain('name="file"; filename="lecture.pdf"');
    expect(serializedBodyText).toContain("Content-Type: application/pdf");
    expect(serializedBodyText).toContain("%PDF-1.4");
    expect(serializedBodyText).toContain('name="source"');
    expect(serializedBodyText).toContain("admin-portal");
  });

  it("maps multipart timeout to 504 PYTHON_AI_TIMEOUT", async () => {
    const abortErr = new Error("The operation was aborted.");
    abortErr.name = "AbortError";
    const mockFetch = vi.fn().mockRejectedValue(abortErr);

    const client = new PythonAiClient({
      baseUrl: "http://127.0.0.1:8001",
      internalApiKey: TEST_INTERNAL_KEY,
      defaultTimeoutMs: 75,
      fetchImpl: mockFetch as unknown as typeof fetch,
    });

    await expect(
      client.requestMultipart("/internal/documents/upload", {
        file: { filename: "slow.pdf", content: Buffer.from("%PDF-1.4") },
        timeoutMs: 75,
      })
    ).rejects.toMatchObject({
      name: "PythonAiClientError",
      statusCode: 504,
      code: "PYTHON_AI_TIMEOUT",
    });
  });

  it("maps unreachable Python service during multipart upload to 502 PYTHON_AI_UNREACHABLE", async () => {
    const mockFetch = vi.fn().mockRejectedValue(new Error("connect ECONNREFUSED"));

    const client = new PythonAiClient({
      baseUrl: "http://127.0.0.1:8001",
      internalApiKey: TEST_INTERNAL_KEY,
      fetchImpl: mockFetch as unknown as typeof fetch,
    });

    await expect(
      client.requestMultipart("/internal/documents/upload", {
        file: { filename: "test.pdf", content: Buffer.from("%PDF-1.4") },
      })
    ).rejects.toMatchObject({
      name: "PythonAiClientError",
      statusCode: 502,
      code: "PYTHON_AI_UNREACHABLE",
    });
  });

  it("maps Python JSON errors safely and redacts INTERNAL_API_KEY from error details", async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            detail: `Rejected request with key ${TEST_INTERNAL_KEY}`,
            status_code: 413,
          }),
          { status: 413, headers: { "Content-Type": "application/json" } }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            detail: `Upstream storage crashed with ${TEST_INTERNAL_KEY}`,
            status_code: 500,
          }),
          { status: 500, headers: { "Content-Type": "application/json" } }
        )
      );

    const client = new PythonAiClient({
      baseUrl: "http://127.0.0.1:8001",
      internalApiKey: TEST_INTERNAL_KEY,
      fetchImpl: mockFetch as unknown as typeof fetch,
    });

    let err413: unknown;
    try {
      await client.requestMultipart("/internal/documents/upload", {
        file: { filename: "big.pdf", content: Buffer.from("%PDF-1.4") },
      });
    } catch (e) {
      err413 = e;
    }
    expect(err413).toBeInstanceOf(PythonAiClientError);
    expect((err413 as PythonAiClientError).statusCode).toBe(413);
    expect((err413 as PythonAiClientError).message).not.toContain(TEST_INTERNAL_KEY);
    expect((err413 as PythonAiClientError).message).toContain("[REDACTED]");

    let err500: unknown;
    try {
      await client.requestMultipart("/internal/documents/upload", {
        file: { filename: "boom.pdf", content: Buffer.from("%PDF-1.4") },
      });
    } catch (e) {
      err500 = e;
    }
    expect(err500).toBeInstanceOf(PythonAiClientError);
    expect((err500 as PythonAiClientError).statusCode).toBe(502);
    expect((err500 as PythonAiClientError).message).not.toContain(TEST_INTERNAL_KEY);
    expect((err500 as PythonAiClientError).message).toContain("[REDACTED]");
  });

  it("preserves existing JSON request() behavior unchanged", async () => {
    const mockFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      expect(headers["Content-Type"]).toBe("application/json");
      expect(headers["X-Internal-API-Key"]).toBe(TEST_INTERNAL_KEY);
      expect(init?.body).toBe(JSON.stringify({ query: "hello" }));
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const client = new PythonAiClient({
      baseUrl: "http://127.0.0.1:8001",
      internalApiKey: TEST_INTERNAL_KEY,
      fetchImpl: mockFetch as unknown as typeof fetch,
    });

    const res = await client.request<{ ok: boolean }>("/internal/probe", {
      method: "POST",
      body: { query: "hello" },
    });
    expect(res).toEqual({ ok: true });
  });
});
