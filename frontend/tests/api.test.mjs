import test from "node:test";
import assert from "node:assert/strict";

import { ApiError } from "../src/api/client.js";
import { ChatApiError, queryChat } from "../src/api/chat.js";
import {
  MAX_UPLOAD_SIZE_BYTES,
  deleteDocument,
  getDocument,
  isDocumentActive,
  listDocuments,
  reindexDocument,
  uploadDocument,
  validatePdfFile,
} from "../src/api/documents.js";

function withMockFetch(handler, fn) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = handler;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      globalThis.fetch = originalFetch;
    });
}

test("validatePdfFile validates extension, non-empty size, and 20 MB limit", () => {
  assert.equal(validatePdfFile(null).valid, false);
  assert.equal(validatePdfFile({ name: "notes.txt", size: 100 }).valid, false);
  assert.equal(validatePdfFile({ name: "empty.pdf", size: 0 }).valid, false);
  assert.equal(
    validatePdfFile({ name: "huge.pdf", size: MAX_UPLOAD_SIZE_BYTES + 1 }).valid,
    false
  );
  assert.deepEqual(validatePdfFile({ name: "manual.PDF", size: 2048 }), {
    valid: true,
    error: null,
  });
});

test("isDocumentActive identifies uploading, uploaded, and processing only", () => {
  assert.equal(isDocumentActive("uploading"), true);
  assert.equal(isDocumentActive("uploaded"), true);
  assert.equal(isDocumentActive("processing"), true);
  assert.equal(isDocumentActive("indexed"), false);
  assert.equal(isDocumentActive("failed"), false);
});

test("listDocuments and getDocument parse backend responses", async () => {
  const sampleDoc = {
    id: "doc-123",
    filename: "sample.pdf",
    status: "indexed",
    file_size_bytes: 1200,
    page_count: 2,
    chunk_count: 5,
  };

  await withMockFetch(
    async (url, opts) => {
      assert.equal(opts.method, "GET");
      if (String(url).endsWith("/api/admin/documents")) {
        return new Response(JSON.stringify({ documents: [sampleDoc], total: 1 }), {
          status: 200,
        });
      }
      if (String(url).endsWith("/api/admin/documents/doc-123")) {
        return new Response(JSON.stringify(sampleDoc), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
    async () => {
      const listRes = await listDocuments();
      assert.equal(listRes.total, 1);
      assert.equal(listRes.documents[0].filename, "sample.pdf");

      const docRes = await getDocument("doc-123");
      assert.equal(docRes.id, "doc-123");
      assert.equal(docRes.status, "indexed");
    }
  );
});

test("uploadDocument sends FormData without manual Content-Type and validates before fetch", async () => {
  let fetchCalled = false;
  await withMockFetch(
    async () => {
      fetchCalled = true;
      return new Response("{}", { status: 201 });
    },
    async () => {
      await assert.rejects(
        () => uploadDocument({ name: "bad.txt", size: 10 }),
        (err) => err instanceof ApiError && err.status === 400
      );
      assert.equal(fetchCalled, false);
    }
  );

  const fakeFile = new File([new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d])], "test.pdf", {
    type: "application/pdf",
  });

  await withMockFetch(
    async (url, opts) => {
      assert.match(String(url), /\/api\/admin\/documents\/upload$/);
      assert.equal(opts.method, "POST");
      assert.ok(opts.body instanceof FormData);
      assert.equal(opts.headers["Content-Type"], undefined);
      return new Response(
        JSON.stringify({ id: "doc-up-1", filename: "test.pdf", status: "uploaded" }),
        { status: 201 }
      );
    },
    async () => {
      const res = await uploadDocument(fakeFile);
      assert.equal(res.id, "doc-up-1");
      assert.equal(res.status, "uploaded");
    }
  );
});

test("reindexDocument and deleteDocument handle 202/200 and map 404/409 errors", async () => {
  await withMockFetch(
    async (url, opts) => {
      if (opts.method === "POST" && String(url).endsWith("/reindex")) {
        return new Response(JSON.stringify({ id: "doc-1", status: "processing" }), {
          status: 202,
        });
      }
      if (opts.method === "DELETE" && String(url).endsWith("/doc-1")) {
        return new Response(
          JSON.stringify({ document_id: "doc-1", filename: "a.pdf", status: "deleted", detail: "ok" }),
          { status: 200 }
        );
      }
      if (opts.method === "DELETE" && String(url).endsWith("/missing")) {
        return new Response(JSON.stringify({ detail: "Document missing not found." }), {
          status: 404,
        });
      }
      return new Response(
        JSON.stringify({ detail: "Document busy cannot be modified while status is 'processing'." }),
        { status: 409 }
      );
    },
    async () => {
      const reindexed = await reindexDocument("doc-1");
      assert.equal(reindexed.status, "processing");

      const deleted = await deleteDocument("doc-1");
      assert.equal(deleted.status, "deleted");

      await assert.rejects(
        () => deleteDocument("missing"),
        (err) => err instanceof ApiError && err.status === 404 && /not found/i.test(err.message)
      );

      await assert.rejects(
        () => deleteDocument("busy"),
        (err) => err instanceof ApiError && err.status === 409 && /processing/i.test(err.message)
      );
    }
  );
});

test("queryChat continues to work via shared client and throws ChatApiError on HTTP 503", async () => {
  await withMockFetch(
    async () =>
      new Response(JSON.stringify({ detail: "Qdrant unavailable" }), { status: 503 }),
    async () => {
      await assert.rejects(
        () => queryChat("Hello?"),
        (err) =>
          err instanceof ChatApiError &&
          err instanceof ApiError &&
          err.status === 503 &&
          err.message === "Qdrant unavailable"
      );
    }
  );
});
