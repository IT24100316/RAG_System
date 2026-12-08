import test from "node:test";
import assert from "node:assert/strict";

import { ApiError, resetUnauthorizedState } from "../src/api/client.js";
import {
  createConversation,
  deleteConversation,
  getConversation,
  listConversations,
  sendConversationMessage,
  updateConversationTitle,
} from "../src/api/conversations.js";
import {
  RAG_MODES,
  normalizeConversationMessages,
  normalizePersistedMessage,
  normalizeSendMessageResponse,
} from "../src/utils/chatHelpers.js";
import {
  executeDeleteConversation,
  executeSelectConversation,
  executeSendMessage,
  getConversationInitial,
  getUserMessageStatusMeta,
  groupConversationsByDate,
  removeConversationFromList,
  sortConversationsByUpdatedDesc,
  upsertConversationInList,
} from "../src/utils/conversationController.js";
import { setStoredToken } from "../src/utils/tokenStorage.js";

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

test("conversation API methods send correct methods, URLs, query params, bodies, auth headers, and AbortSignals", async () => {
  const storage = createMemorySessionStorage();
  const controller = new AbortController();
  const calls = [];
  const sampleConv = {
    id: "conv-123",
    title: "Test Conv",
    created_at: "2026-12-08T10:00:00.000Z",
    updated_at: "2026-12-08T10:00:00.000Z",
  };

  await withSessionStorage(storage, async () => {
    resetUnauthorizedState();
    setStoredToken("conv-jwt-token");

    await withMockFetch(
      async (url, opts) => {
        calls.push({ url: String(url), opts });

        if (String(url).includes("/api/conversations?")) {
          return new Response(
            JSON.stringify({ conversations: [sampleConv], total: 1, limit: 10, offset: 5 }),
            { status: 200 }
          );
        }
        if (String(url).endsWith("/api/conversations") && opts.method === "POST") {
          return new Response(JSON.stringify({ conversation: sampleConv }), { status: 201 });
        }
        if (String(url).endsWith("/api/conversations/conv%2F1") && opts.method === "GET") {
          return new Response(JSON.stringify({ conversation: sampleConv, messages: [] }), {
            status: 200,
          });
        }
        if (String(url).endsWith("/api/conversations/conv-123") && opts.method === "PATCH") {
          return new Response(
            JSON.stringify({ conversation: { ...sampleConv, title: "Renamed" } }),
            { status: 200 }
          );
        }
        if (String(url).endsWith("/api/conversations/conv-123") && opts.method === "DELETE") {
          return new Response(
            JSON.stringify({ deleted: true, conversation_id: "conv-123" }),
            { status: 200 }
          );
        }
        if (
          String(url).endsWith("/api/conversations/conv-123/messages") &&
          opts.method === "POST"
        ) {
          return new Response(
            JSON.stringify({
              user_message: { id: "u-1", role: "user", content: "Hello", sequence_number: 1, turn_status: "completed" },
              assistant_message: { id: "a-1", role: "assistant", content: "Hi", sequence_number: 2, turn_status: "completed", status: "answered" },
              agent_response: { status: "answered", original_question: "Hello", answer: "Hi", citations: [] },
            }),
            { status: 201 }
          );
        }
        throw new Error(`Unexpected request: ${opts.method} ${url}`);
      },
      async () => {
        const listRes = await listConversations({ limit: 10, offset: 5, signal: controller.signal });
        assert.equal(listRes.total, 1);
        assert.equal(calls[0].opts.method, "GET");
        assert.match(calls[0].url, /\/api\/conversations\?limit=10&offset=5$/);
        assert.equal(calls[0].opts.headers.Authorization, "Bearer conv-jwt-token");
        assert.equal(calls[0].opts.signal, controller.signal);

        const created = await createConversation({ title: "  Test Conv  ", signal: controller.signal });
        assert.equal(created.conversation.id, "conv-123");
        assert.equal(calls[1].opts.method, "POST");
        assert.deepEqual(JSON.parse(calls[1].opts.body), { title: "Test Conv" });

        const detail = await getConversation("conv/1", { signal: controller.signal });
        assert.deepEqual(detail.messages, []);
        assert.match(calls[2].url, /\/api\/conversations\/conv%2F1$/);

        const updated = await updateConversationTitle("conv-123", "  Renamed  ", {
          signal: controller.signal,
        });
        assert.equal(updated.conversation.title, "Renamed");
        assert.equal(calls[3].opts.method, "PATCH");
        assert.deepEqual(JSON.parse(calls[3].opts.body), { title: "Renamed" });

        const deleted = await deleteConversation("conv-123", { signal: controller.signal });
        assert.equal(deleted.deleted, true);
        assert.equal(calls[4].opts.method, "DELETE");

        const sent = await sendConversationMessage("conv-123", "  Hello  ", {
          signal: controller.signal,
        });
        assert.equal(sent.assistant_message.id, "a-1");
        assert.equal(calls[5].opts.method, "POST");
        assert.deepEqual(JSON.parse(calls[5].opts.body), { content: "Hello" });
        assert.equal(calls[5].opts.signal, controller.signal);
      }
    );
  });
});

test("conversation API preserves HTTP 401, 404, 409, 422, 502, and 504 statuses on ApiError", async () => {
  const storage = createMemorySessionStorage();
  const statuses = [401, 404, 409, 422, 502, 504];

  await withSessionStorage(storage, async () => {
    for (const status of statuses) {
      resetUnauthorizedState();
      setStoredToken("jwt-token");

      await withMockFetch(
        async () =>
          new Response(JSON.stringify({ detail: `Error ${status}` }), {
            status,
            headers: { "Content-Type": "application/json" },
          }),
        async () => {
          await assert.rejects(
            () => sendConversationMessage("conv-1", "Question"),
            (err) => err instanceof ApiError && err.status === status
          );
        }
      );
    }
  });
});

test("normalizePersistedMessage and normalizeConversationMessages preserve statuses, citations, ordering, and omit missing agent metadata", () => {
  const citation = {
    document_id: "doc-1",
    filename: "lecture_3.pdf",
    page_number: 19,
    chunk_index: 31,
    score: 0.65,
    snippet: "XCON saved $25 million.",
  };

  const userDto = {
    id: "m-1",
    conversation_id: "c-1",
    role: "user",
    content: "What is XCON?",
    citations: null,
    status: null,
    sequence_number: 1,
    turn_status: "failed",
    reply_to_message_id: null,
    created_at: "2026-12-08T10:00:00.000Z",
  };
  const assistantDto = {
    id: "m-2",
    conversation_id: "c-1",
    role: "assistant",
    content: "XCON is an expert system.",
    citations: [citation],
    status: "answered",
    sequence_number: 2,
    turn_status: "completed",
    reply_to_message_id: "m-1",
    created_at: "2026-12-08T10:00:02.000Z",
  };
  const processingUserDto = {
    ...userDto,
    id: "m-3",
    sequence_number: 3,
    turn_status: "processing",
  };

  const normalizedUser = normalizePersistedMessage(userDto);
  assert.equal(normalizedUser.text, "What is XCON?");
  assert.equal(normalizedUser.turn_status, "failed");
  assert.deepEqual(normalizedUser.citations, []);

  // Out-of-order input is sorted by sequence_number ASC
  const ordered = normalizeConversationMessages([processingUserDto, assistantDto, userDto]);
  assert.deepEqual(
    ordered.map((m) => m.sequence_number),
    [1, 2, 3]
  );
  assert.equal(ordered[2].turn_status, "processing");

  // Historical assistant message does not invent agent_response metadata
  const historicalAssistant = ordered[1];
  assert.equal(historicalAssistant.mode, RAG_MODES.AGENT);
  assert.equal(historicalAssistant.citations.length, 1);
  assert.equal(historicalAssistant.retrieved_chunks_count, undefined);
  assert.equal(historicalAssistant.attempts_used, undefined);
  assert.equal(historicalAssistant.final_query, null);
});

test("normalizeSendMessageResponse attaches live agent_response metadata and preserves citations", () => {
  const citation = {
    document_id: "doc-1",
    filename: "lecture_3.pdf",
    page_number: 19,
    chunk_index: 31,
    score: 0.65,
    snippet: "XCON saved $25 million.",
  };

  const { userMessage, assistantMessage } = normalizeSendMessageResponse({
    user_message: {
      id: "u-1",
      conversation_id: "c-1",
      role: "user",
      content: "Why was it important?",
      citations: null,
      status: null,
      sequence_number: 3,
      turn_status: "completed",
      reply_to_message_id: null,
      created_at: "2026-12-08T10:01:00.000Z",
    },
    assistant_message: {
      id: "a-1",
      conversation_id: "c-1",
      role: "assistant",
      content: "XCON saved DEC $25 million.",
      citations: [citation],
      status: "answered",
      sequence_number: 4,
      turn_status: "completed",
      reply_to_message_id: "u-1",
      created_at: "2026-12-08T10:01:02.000Z",
    },
    agent_response: {
      status: "answered",
      original_question: "Why was it important?",
      final_query: "Why was XCON important?",
      answer: "XCON saved DEC $25 million.",
      citations: [citation],
      clarification_question: null,
      reason: "Grounded.",
      used_fallback: false,
      retrieved_chunks_count: 5,
      attempts_used: 1,
    },
  });

  assert.equal(userMessage.turn_status, "completed");
  assert.equal(assistantMessage.final_query, "Why was XCON important?");
  assert.equal(assistantMessage.retrieved_chunks_count, 5);
  assert.equal(assistantMessage.attempts_used, 1);
  assert.equal(assistantMessage.used_fallback, false);
  assert.equal(assistantMessage.citations.length, 1);
});

test("conversation list sorting, upsert, removal, and user turn_status metadata", () => {
  const older = { id: "c-1", title: "Older", updated_at: "2026-12-08T09:00:00.000Z" };
  const newer = { id: "c-2", title: "Newer", updated_at: "2026-12-08T10:00:00.000Z" };

  assert.deepEqual(
    sortConversationsByUpdatedDesc([older, newer]).map((c) => c.id),
    ["c-2", "c-1"]
  );

  const bumpedOlder = { ...older, updated_at: "2026-12-08T11:00:00.000Z" };
  assert.deepEqual(
    upsertConversationInList([newer, older], bumpedOlder).map((c) => c.id),
    ["c-1", "c-2"]
  );

  assert.deepEqual(
    removeConversationFromList([newer, older], "c-2").map((c) => c.id),
    ["c-1"]
  );

  assert.equal(getUserMessageStatusMeta({ turn_status: "processing" }).isProcessing, true);
  assert.equal(getUserMessageStatusMeta({ turn_status: "failed" }).isFailed, true);
  assert.equal(getUserMessageStatusMeta({ turn_status: "completed" }).label, null);
});

test("executeSelectConversation enforces race protection and handles 404", async () => {
  let staleApplied = false;
  let currentEpoch = 2;

  const staleRes = await executeSelectConversation({
    conversationId: "c-old",
    isCurrentRequest: () => currentEpoch === 1,
    getConversationFn: async () => ({
      conversation: { id: "c-old", title: "Old" },
      messages: [],
    }),
    onSuccess: () => {
      staleApplied = true;
    },
  });
  assert.equal(staleRes, null);
  assert.equal(staleApplied, false);

  let notFoundHandled = false;
  await executeSelectConversation({
    conversationId: "c-missing",
    isCurrentRequest: () => true,
    getConversationFn: async () => {
      throw new ApiError("Conversation not found.", { status: 404 });
    },
    onNotFound: (classified) => {
      notFoundHandled = classified.isNotFound;
    },
  });
  assert.equal(notFoundHandled, true);
});

test("executeDeleteConversation clears active state when deleting active conversation", async () => {
  let cleared = false;
  let listCount = 0;

  const res = await executeDeleteConversation({
    conversationId: "c-1",
    activeConversationId: "c-1",
    deleteConversationFn: async () => ({ deleted: true, conversation_id: "c-1" }),
    listConversationsFn: async () => ({ conversations: [] }),
    onDeleted: ({ wasActive, refreshedList }) => {
      cleared = wasActive;
      listCount = refreshedList.length;
    },
  });

  assert.equal(res.deleted, true);
  assert.equal(cleared, true);
  assert.equal(listCount, 0);
});

test("executeSendMessage auto-creates on first message, reuses activeConversationId, and handles 409/502/404", async () => {
  let createCalls = 0;
  let createdConvId = null;
  let optimisticCount = 0;
  let successPayload = null;

  await executeSendMessage({
    content: "What is XCON?",
    activeConversationId: null,
    createConversationFn: async ({ title }) => {
      createCalls += 1;
      assert.equal(title, "What is XCON?");
      return { conversation: { id: "conv-new", title, updated_at: "2026-12-08T10:00:00.000Z" } };
    },
    sendConversationMessageFn: async (convId, content) => {
      assert.equal(convId, "conv-new");
      assert.equal(content, "What is XCON?");
      return {
        user_message: { id: "u-1", role: "user", content, sequence_number: 1, turn_status: "completed" },
        assistant_message: { id: "a-1", role: "assistant", content: "Expert system.", sequence_number: 2, turn_status: "completed", status: "answered" },
        agent_response: { status: "answered", original_question: content, answer: "Expert system.", citations: [], retrieved_chunks_count: 2, attempts_used: 1 },
      };
    },
    listConversationsFn: async () => ({ conversations: [{ id: "conv-new", title: "What is XCON?", updated_at: "2026-12-08T10:00:01.000Z" }] }),
    onConversationCreated: (conv) => {
      createdConvId = conv.id;
    },
    onOptimisticUserMessage: () => {
      optimisticCount += 1;
    },
    onSuccess: (payload) => {
      successPayload = payload;
    },
  });

  assert.equal(createCalls, 1);
  assert.equal(createdConvId, "conv-new");
  assert.equal(optimisticCount, 1);
  assert.equal(successPayload.assistantMessage.answer, "Expert system.");

  // Subsequent message reuses activeConversationId without calling createConversationFn
  let secondCreateCalls = 0;
  await executeSendMessage({
    content: "Follow up",
    activeConversationId: "conv-new",
    createConversationFn: async () => {
      secondCreateCalls += 1;
    },
    sendConversationMessageFn: async (convId) => {
      assert.equal(convId, "conv-new");
      return {
        user_message: { id: "u-2", role: "user", content: "Follow up", sequence_number: 3, turn_status: "completed" },
        assistant_message: { id: "a-2", role: "assistant", content: "Follow-up answer", sequence_number: 4, turn_status: "completed", status: "answered" },
        agent_response: { status: "answered", original_question: "Follow up", answer: "Follow-up answer", citations: [] },
      };
    },
  });
  assert.equal(secondCreateCalls, 0);

  // 409 conflict reloads history
  let conflictHandled = false;
  let reloadedOnConflict = null;
  await executeSendMessage({
    content: "Competing",
    activeConversationId: "conv-new",
    sendConversationMessageFn: async () => {
      throw new ApiError("Conversation busy.", { status: 409 });
    },
    getConversationFn: async () => ({
      conversation: { id: "conv-new" },
      messages: [{ id: "u-1", role: "user", content: "What is XCON?", sequence_number: 1, turn_status: "processing" }],
    }),
    onConflict: (classified, reloaded) => {
      conflictHandled = classified.isConflict;
      reloadedOnConflict = reloaded;
    },
  });
  assert.equal(conflictHandled, true);
  assert.equal(reloadedOnConflict[0].turn_status, "processing");

  // 502 failure preserves input and reloads failed user turn
  let failureStatus = 0;
  let preservedInput = null;
  let reloadedOnFail = null;
  await executeSendMessage({
    content: "Will fail",
    activeConversationId: "conv-new",
    sendConversationMessageFn: async () => {
      throw new ApiError("Upstream 502", { status: 502 });
    },
    getConversationFn: async () => ({
      conversation: { id: "conv-new" },
      messages: [{ id: "u-fail", role: "user", content: "Will fail", sequence_number: 5, turn_status: "failed" }],
    }),
    onFailure: (classified, reloaded, _convId, preserved) => {
      failureStatus = classified.status;
      reloadedOnFail = reloaded;
      preservedInput = preserved;
    },
  });
  assert.equal(failureStatus, 502);
  assert.equal(preservedInput, "Will fail");
  assert.equal(reloadedOnFail[0].turn_status, "failed");
});

test("getConversationInitial extracts first alphanumeric uppercase character or defaults to C", () => {
  assert.equal(getConversationInitial("Project Proposal"), "P");
  assert.equal(getConversationInitial("  rag summary"), "R");
  assert.equal(getConversationInitial("42nd report"), "4");
  assert.equal(getConversationInitial("   ---  "), "C");
  assert.equal(getConversationInitial(null), "C");
});

test("groupConversationsByDate groups conversations into Today, Yesterday, and Earlier", () => {
  const now = new Date(2026, 11, 8, 15, 30, 0);
  const todayItem = { id: "t1", updated_at: new Date(2026, 11, 8, 9, 0, 0).toISOString() };
  const yesterdayItem = { id: "y1", updated_at: new Date(2026, 11, 7, 18, 0, 0).toISOString() };
  const earlierItem = { id: "e1", updated_at: new Date(2026, 11, 2, 12, 0, 0).toISOString() };
  const missingDateItem = { id: "m1" };

  const groups = groupConversationsByDate(
    [earlierItem, todayItem, missingDateItem, yesterdayItem],
    now
  );

  assert.deepEqual(
    groups.map((g) => ({ label: g.label, ids: g.items.map((c) => c.id) })),
    [
      { label: "Today", ids: ["t1"] },
      { label: "Yesterday", ids: ["y1"] },
      { label: "Earlier", ids: ["e1", "m1"] },
    ]
  );

  assert.deepEqual(groupConversationsByDate([], now), []);
});
