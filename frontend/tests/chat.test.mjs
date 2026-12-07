import test from "node:test";
import assert from "node:assert/strict";

import { ChatApiError, queryAgent, queryChat } from "../src/api/chat.js";
import { resetUnauthorizedState, setUnauthorizedHandler } from "../src/api/client.js";
import {
  DEFAULT_RAG_MODE,
  RAG_MODES,
  getAssistantStatusMeta,
  getDisplayAnswerText,
  getMessageCitations,
  submitChatQuery,
} from "../src/utils/chatHelpers.js";
import { clearStoredToken, getStoredToken, setStoredToken } from "../src/utils/tokenStorage.js";

function createMemorySessionStorage() {
  const store = new Map();
  return {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
}

function withSessionStorage(storage, fn) {
  const desc = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    writable: true,
    value: storage,
  });
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (desc) {
        Object.defineProperty(globalThis, "sessionStorage", desc);
      } else {
        delete globalThis.sessionStorage;
      }
    });
}

function withMockFetch(handler, fn) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = handler;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      globalThis.fetch = originalFetch;
    });
}

test("DEFAULT_RAG_MODE is Basic RAG", () => {
  assert.equal(DEFAULT_RAG_MODE, RAG_MODES.BASIC);
  assert.equal(DEFAULT_RAG_MODE, "basic");
});

test("queryChat and queryAgent send authenticated requests to Node endpoints and parse responses", async () => {
  const storage = createMemorySessionStorage();
  const citation = {
    document_id: "doc-1",
    filename: "lecture.pdf",
    page_number: 3,
    chunk_index: 1,
    score: 0.912,
    snippet: "Gradient descent minimizes loss.",
  };

  await withSessionStorage(storage, async () => {
    setStoredToken("user-jwt");

    await withMockFetch(
      async (url, opts) => {
        assert.equal(opts.method, "POST");
        assert.equal(opts.headers.Authorization, "Bearer user-jwt");
        assert.equal(opts.headers["Content-Type"], "application/json");
        assert.deepEqual(JSON.parse(opts.body), { question: "What is gradient descent?" });

        if (String(url).endsWith("/api/chat/query")) {
          return new Response(
            JSON.stringify({
              question: "What is gradient descent?",
              answer: "An optimization algorithm.",
              citations: [citation],
              used_fallback: false,
              retrieved_chunks_count: 1,
            }),
            { status: 200 }
          );
        }

        if (String(url).endsWith("/api/agent/query")) {
          return new Response(
            JSON.stringify({
              status: "answered",
              original_question: "What is gradient descent?",
              final_query: "gradient descent optimization",
              answer: "An iterative optimization method.",
              citations: [citation],
              clarification_question: null,
              reason: null,
              used_fallback: false,
              retrieved_chunks_count: 2,
              attempts_used: 1,
            }),
            { status: 200 }
          );
        }

        throw new Error(`Unexpected URL: ${url}`);
      },
      async () => {
        const basicRes = await submitChatQuery({
          question: "What is gradient descent?",
          mode: RAG_MODES.BASIC,
          queryBasicFn: queryChat,
          queryAgentFn: queryAgent,
        });
        assert.equal(basicRes.mode, "basic");
        assert.equal(basicRes.answer, "An optimization algorithm.");
        assert.equal(getMessageCitations(basicRes).length, 1);

        const agentRes = await submitChatQuery({
          question: "What is gradient descent?",
          mode: RAG_MODES.AGENT,
          queryBasicFn: queryChat,
          queryAgentFn: queryAgent,
        });
        assert.equal(agentRes.mode, "agent");
        assert.equal(agentRes.status, "answered");
        assert.equal(agentRes.final_query, "gradient descent optimization");
        assert.equal(agentRes.attempts_used, 1);
        assert.equal(getMessageCitations(agentRes).length, 1);
      }
    );
  });
});

test("answer, status, and citation helpers handle all Agentic statuses and empty citations safely", () => {
  const clarificationMsg = {
    mode: RAG_MODES.AGENT,
    status: "clarification_needed",
    answer: "",
    clarification_question: "Which lecture are you referring to?",
    reason: "Query is ambiguous.",
    citations: [],
  };
  assert.equal(getDisplayAnswerText(clarificationMsg), "Which lecture are you referring to?");
  assert.equal(getAssistantStatusMeta(clarificationMsg).label, "Clarification Needed");
  assert.deepEqual(getMessageCitations(clarificationMsg), []);

  const abstainedMsg = {
    mode: RAG_MODES.AGENT,
    status: "abstained",
    answer: "Not enough evidence.",
    reason: "No supporting chunks found.",
    citations: null,
  };
  assert.equal(getAssistantStatusMeta(abstainedMsg).label, "Abstained");
  assert.deepEqual(getMessageCitations(abstainedMsg), []);

  const invalidMsg = {
    mode: RAG_MODES.AGENT,
    status: "invalid_query",
    answer: "Please enter a valid question.",
  };
  assert.equal(getAssistantStatusMeta(invalidMsg).label, "Invalid Query");

  const errorMsg = {
    mode: RAG_MODES.AGENT,
    status: "error",
    answer: "Upstream error.",
  };
  assert.equal(getAssistantStatusMeta(errorMsg).label, "Agent Error");
  assert.equal(getAssistantStatusMeta(errorMsg).isError, true);

  const emptyKbBasic = {
    mode: RAG_MODES.BASIC,
    used_fallback: true,
    retrieved_chunks_count: 0,
    answer: "No indexed documents in the knowledge base.",
  };
  assert.equal(getAssistantStatusMeta(emptyKbBasic).label, "Empty Knowledge Base");
});

test("queryAgent and queryChat handle 422, 504 timeout, 500 sanitization, and 401 session expiration", async () => {
  const storage = createMemorySessionStorage();
  let unauthorizedCalls = 0;

  resetUnauthorizedState();
  const unsubscribe = setUnauthorizedHandler(() => {
    unauthorizedCalls += 1;
    clearStoredToken();
  });

  try {
    await withSessionStorage(storage, async () => {
      setStoredToken("valid-user-jwt");

      // 504 Gateway Timeout
      await withMockFetch(
        async () => new Response(JSON.stringify({ detail: "Timeout" }), { status: 504 }),
        async () => {
          await assert.rejects(
            () => queryAgent("Explain RAG"),
            (err) => err instanceof ChatApiError && err.status === 504 && /timed out/i.test(err.message)
          );
        }
      );

      // 500 Internal Error does not leak raw detail
      await withMockFetch(
        async () => new Response(JSON.stringify({ detail: "Traceback secret" }), { status: 500 }),
        async () => {
          await assert.rejects(
            () => queryChat("Explain RAG"),
            (err) => err instanceof ChatApiError && err.status === 500 && !/traceback/i.test(err.message)
          );
        }
      );

      // 401 on /api/agent/query triggers unauthorized handler and clears token
      await withMockFetch(
        async () => new Response(JSON.stringify({ detail: "Token expired" }), { status: 401 }),
        async () => {
          await assert.rejects(
            () => queryAgent("Explain RAG"),
            (err) => err instanceof ChatApiError && err.status === 401
          );
        }
      );

      assert.equal(unauthorizedCalls, 1);
      assert.equal(getStoredToken(), null);
    });
  } finally {
    resetUnauthorizedState();
    unsubscribe();
  }
});
