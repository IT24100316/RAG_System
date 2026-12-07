import test from "node:test";
import assert from "node:assert/strict";

import { ApiError } from "../src/api/client.js";
import { fetchSystemHealth } from "../src/api/health.js";
import {
  HEALTH_SERVICE_DEFINITIONS,
  deriveHealthDisplayState,
} from "../src/utils/healthHelpers.js";

function withMockFetch(handler, fn) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = handler;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      globalThis.fetch = originalFetch;
    });
}

function makeHealthPayload({
  status = "ok",
  backend = { status: "connected", detail: "Node.js API is running." },
  postgresql = { status: "connected", detail: "PostgreSQL connection succeeded." },
  python_ai = { status: "connected", detail: "FastAPI backend is running." },
  qdrant = {
    status: "connected",
    detail: "Qdrant is reachable.",
    collection_config: {
      collection_name: "document_chunks",
      vector_size: 768,
      distance_metric: "Cosine",
    },
  },
} = {}) {
  return {
    status,
    app_name: "Advanced Agentic RAG System",
    environment: "development",
    version: "0.1.0",
    services: {
      backend,
      postgresql,
      python_ai,
      qdrant,
    },
  };
}

test("HEALTH_SERVICE_DEFINITIONS uses accurate Node.js and Python AI labels", () => {
  assert.deepEqual(
    HEALTH_SERVICE_DEFINITIONS.map((d) => ({ key: d.key, label: d.label })),
    [
      { key: "backend", label: "Node.js Backend" },
      { key: "postgresql", label: "PostgreSQL Database" },
      { key: "python_ai", label: "Python AI Service" },
      { key: "qdrant", label: "Qdrant Vector Database" },
    ]
  );
});

test("deriveHealthDisplayState handles loading and health API request failure without fake service cards", () => {
  const loadingState = deriveHealthDisplayState({ loading: true, error: null, data: null });
  assert.equal(loadingState.overallStatus, "loading");
  assert.equal(loadingState.headerLabel, "Checking Backend...");
  assert.deepEqual(loadingState.services, []);

  const errorState = deriveHealthDisplayState({
    loading: false,
    error: "Unable to reach the backend server.",
    data: null,
  });
  assert.equal(errorState.overallStatus, "error");
  assert.equal(errorState.headerLabel, "Backend Unreachable");
  assert.equal(errorState.summaryLabel, "Unreachable");
  assert.deepEqual(errorState.services, []);
  assert.match(errorState.error, /unable to reach/i);
});

test("deriveHealthDisplayState handles all four services healthy", () => {
  const state = deriveHealthDisplayState({
    loading: false,
    error: null,
    data: makeHealthPayload(),
  });

  assert.equal(state.overallStatus, "ok");
  assert.equal(state.headerLabel, "System Healthy");
  assert.equal(state.summaryLabel, "All Systems Connected");
  assert.deepEqual(state.unavailableLabels, []);
  assert.equal(state.services.length, 4);
  assert.ok(state.services.every((s) => s.status === "connected"));
  assert.equal(state.services[3].collectionConfig.collection_name, "document_chunks");
});

test("deriveHealthDisplayState handles individual and multiple unavailable services in degraded state", () => {
  // 1. Node.js backend unavailable
  const nodeDown = deriveHealthDisplayState({
    loading: false,
    error: null,
    data: makeHealthPayload({
      status: "degraded",
      backend: { status: "unavailable", detail: "Node.js backend unavailable." },
    }),
  });
  assert.equal(nodeDown.overallStatus, "degraded");
  assert.deepEqual(nodeDown.unavailableLabels, ["Node.js Backend"]);
  assert.equal(nodeDown.services.length, 4);

  // 2. PostgreSQL unavailable
  const pgDown = deriveHealthDisplayState({
    loading: false,
    error: null,
    data: makeHealthPayload({
      status: "degraded",
      postgresql: { status: "unavailable", detail: "PostgreSQL is unreachable." },
    }),
  });
  assert.equal(pgDown.overallStatus, "degraded");
  assert.deepEqual(pgDown.unavailableLabels, ["PostgreSQL Database"]);

  // 3. Python AI service unavailable
  const pythonDown = deriveHealthDisplayState({
    loading: false,
    error: null,
    data: makeHealthPayload({
      status: "degraded",
      python_ai: { status: "unavailable", detail: "Python AI service is unreachable." },
    }),
  });
  assert.equal(pythonDown.overallStatus, "degraded");
  assert.deepEqual(pythonDown.unavailableLabels, ["Python AI Service"]);

  // 4. Qdrant unavailable
  const qdrantDown = deriveHealthDisplayState({
    loading: false,
    error: null,
    data: makeHealthPayload({
      status: "degraded",
      qdrant: { status: "unavailable", detail: "Qdrant is unavailable.", collection_config: null },
    }),
  });
  assert.equal(qdrantDown.overallStatus, "degraded");
  assert.deepEqual(qdrantDown.unavailableLabels, ["Qdrant Vector Database"]);

  // 5. Multiple services unavailable
  const multiDown = deriveHealthDisplayState({
    loading: false,
    error: null,
    data: makeHealthPayload({
      status: "degraded",
      postgresql: { status: "unavailable", detail: "PostgreSQL is unreachable." },
      python_ai: { status: "unavailable", detail: "Python AI service timed out." },
      qdrant: { status: "unavailable", detail: "Qdrant status unavailable.", collection_config: null },
    }),
  });
  assert.equal(multiDown.overallStatus, "degraded");
  assert.equal(multiDown.headerLabel, "System Degraded");
  assert.deepEqual(multiDown.unavailableLabels, [
    "PostgreSQL Database",
    "Python AI Service",
    "Qdrant Vector Database",
  ]);
  assert.equal(multiDown.services[0].status, "connected");
});

test("fetchSystemHealth parses HTTP 200 ok and HTTP 200 degraded responses and rejects failures", async () => {
  await withMockFetch(
    async (_url, opts) => {
      assert.equal(opts.method, "GET");
      assert.equal(opts.headers.Authorization, undefined);
      return new Response(
        JSON.stringify(
          makeHealthPayload({
            status: "degraded",
            qdrant: { status: "unavailable", detail: "Qdrant is unreachable." },
          })
        ),
        { status: 200 }
      );
    },
    async () => {
      const payload = await fetchSystemHealth();
      assert.equal(payload.status, "degraded");
      const display = deriveHealthDisplayState({ loading: false, error: null, data: payload });
      assert.equal(display.overallStatus, "degraded");
      assert.deepEqual(display.unavailableLabels, ["Qdrant Vector Database"]);
    }
  );

  await withMockFetch(
    async () => new Response(JSON.stringify({ detail: "Gateway error" }), { status: 500 }),
    async () => {
      await assert.rejects(
        () => fetchSystemHealth(),
        (err) => err instanceof ApiError && err.status === 500
      );
    }
  );

  await withMockFetch(
    async () => new Response(JSON.stringify({ invalid: true }), { status: 200 }),
    async () => {
      await assert.rejects(
        () => fetchSystemHealth(),
        (err) => err instanceof ApiError && /invalid health response/i.test(err.message)
      );
    }
  );
});
