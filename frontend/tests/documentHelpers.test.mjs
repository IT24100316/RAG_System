import test from "node:test";
import assert from "node:assert/strict";

import {
  POLL_INTERVAL_MS,
  canDeleteDocument,
  canReindexDocument,
  classifyDocumentError,
  computeDocumentMetrics,
  formatFileSize,
  formatTimestamp,
  getStatusBadgeMeta,
  hasActiveDocuments,
  removeDocumentFromList,
  shouldPollDocuments,
  upsertDocumentInList,
} from "../src/utils/documentHelpers.js";

test("POLL_INTERVAL_MS is 2500 ms", () => {
  assert.equal(POLL_INTERVAL_MS, 2500);
});

test("computeDocumentMetrics counts total, indexed, processing (uploading/uploaded/processing), and failed", () => {
  assert.deepEqual(computeDocumentMetrics([]), {
    total: 0,
    indexed: 0,
    processing: 0,
    failed: 0,
  });

  const docs = [
    { id: "1", status: "uploading" },
    { id: "2", status: "uploaded" },
    { id: "3", status: "processing" },
    { id: "4", status: "indexed" },
    { id: "5", status: "indexed" },
    { id: "6", status: "failed" },
  ];

  assert.deepEqual(computeDocumentMetrics(docs), {
    total: 6,
    indexed: 2,
    processing: 3,
    failed: 1,
  });
});

test("hasActiveDocuments returns true only when at least one document is active", () => {
  assert.equal(hasActiveDocuments([]), false);
  assert.equal(hasActiveDocuments([{ status: "indexed" }, { status: "failed" }]), false);
  assert.equal(hasActiveDocuments([{ status: "indexed" }, { status: "uploading" }]), true);
  assert.equal(hasActiveDocuments([{ status: "uploaded" }]), true);
  assert.equal(hasActiveDocuments([{ status: "processing" }]), true);
});

test("getStatusBadgeMeta handles all 5 statuses and unexpected/missing values safely", () => {
  for (const [status, expectedLabel] of [
    ["uploading", "Uploading"],
    ["uploaded", "Uploaded"],
    ["processing", "Processing"],
    ["indexed", "Indexed"],
    ["failed", "Failed"],
  ]) {
    const meta = getStatusBadgeMeta(status);
    assert.equal(meta.label, expectedLabel);
    assert.ok(meta.badgeClass.length > 0);
    assert.equal(meta.badgeClass.includes("-300"), false);
  }

  assert.equal(getStatusBadgeMeta(undefined).label, "Unknown");
  assert.equal(getStatusBadgeMeta(undefined).badgeClass.includes("bg-slate-800"), false);
  assert.equal(getStatusBadgeMeta(null).label, "Unknown");
  assert.equal(getStatusBadgeMeta("custom_state").label, "custom_state");
});

test("formatFileSize and formatTimestamp format valid values and handle invalid inputs", () => {
  assert.equal(formatFileSize(0), "0 B");
  assert.equal(formatFileSize(512), "512 B");
  assert.equal(formatFileSize(1536), "1.5 KB");
  assert.equal(formatFileSize(2 * 1024 * 1024), "2.00 MB");
  assert.equal(formatFileSize(-1), "—");
  assert.equal(formatFileSize(null), "—");

  assert.equal(formatTimestamp(null), "—");
  assert.equal(formatTimestamp("not-a-date"), "—");
  const formatted = formatTimestamp("2026-12-05T15:00:00Z");
  assert.notEqual(formatted, "—");
  assert.ok(formatted.includes("2026"));
});

test("upsertDocumentInList prepends new doc and deduplicates by id", () => {
  const existing = [
    { id: "1", filename: "a.pdf", status: "indexed" },
    { id: "2", filename: "b.pdf", status: "failed" },
  ];
  const added = upsertDocumentInList(existing, { id: "3", filename: "c.pdf", status: "uploaded" });
  assert.deepEqual(
    added.map((d) => d.id),
    ["3", "1", "2"]
  );
  const updated = upsertDocumentInList(added, { id: "1", filename: "a.pdf", status: "processing" });
  assert.deepEqual(
    updated.map((d) => d.id),
    ["1", "3", "2"]
  );
});

test("canReindexDocument and canDeleteDocument enforce backend status eligibility", () => {
  assert.equal(canReindexDocument({ status: "uploading", has_stored_file: true }), false);
  assert.equal(canReindexDocument({ status: "processing", has_stored_file: true }), false);
  assert.equal(canReindexDocument({ status: "indexed", has_stored_file: false }), false);
  assert.equal(canReindexDocument({ status: "uploaded", has_stored_file: true }), true);
  assert.equal(canReindexDocument({ status: "indexed", has_stored_file: true }), true);
  assert.equal(canReindexDocument({ status: "failed", has_stored_file: true }), true);

  assert.equal(canDeleteDocument({ status: "uploading" }), false);
  assert.equal(canDeleteDocument({ status: "processing" }), false);
  assert.equal(canDeleteDocument({ status: "uploaded" }), true);
  assert.equal(canDeleteDocument({ status: "indexed" }), true);
  assert.equal(canDeleteDocument({ status: "failed" }), true);
});

test("removeDocumentFromList removes only the target document id", () => {
  const docs = [
    { id: "1", filename: "a.pdf", status: "indexed" },
    { id: "2", filename: "b.pdf", status: "failed" },
  ];
  assert.deepEqual(
    removeDocumentFromList(docs, "1").map((d) => d.id),
    ["2"]
  );
  assert.equal(removeDocumentFromList(docs, "missing").length, 2);
});

test("classifyDocumentError maps 401, 403, 504, 404, 409, validation, network, and 5xx safely", () => {
  const err401 = classifyDocumentError({ status: 401, message: "Unauthorized" });
  assert.equal(err401.kind, "unauthorized");
  assert.equal(err401.shouldStopPolling, true);
  assert.equal(err401.isForbidden, false);

  const err403 = classifyDocumentError({ status: 403, message: "Forbidden" });
  assert.equal(err403.kind, "forbidden");
  assert.equal(err403.isForbidden, true);
  assert.equal(err403.shouldStopPolling, true);

  const err504 = classifyDocumentError(new ApiErrorLike(504, "Timed out waiting for AI service."));
  assert.equal(err504.kind, "timeout");
  assert.equal(err504.isTimeout, true);
  assert.equal(err504.shouldRefreshList, true);

  const err404 = classifyDocumentError(new ApiErrorLike(404, "Document not found."));
  assert.equal(err404.kind, "not_found");
  assert.equal(err404.shouldRefreshList, true);

  const err409 = classifyDocumentError(new ApiErrorLike(409, "Document is processing."));
  assert.equal(err409.kind, "conflict");
  assert.equal(err409.shouldRefreshList, true);

  const err413 = classifyDocumentError(new ApiErrorLike(413, "File exceeds 20 MB."));
  assert.equal(err413.kind, "validation");

  const errNet = classifyDocumentError(new ApiErrorLike(0, "Unable to reach the backend server."));
  assert.equal(errNet.kind, "network");

  const err500 = classifyDocumentError(new ApiErrorLike(500, "Raw stack trace leak"));
  assert.equal(err500.kind, "server");
  assert.doesNotMatch(err500.message, /stack trace/i);
});

function ApiErrorLike(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

test("shouldPollDocuments stops polling when pollingDisabled is true (e.g. after 401/403)", () => {
  const activeDocs = [{ id: "1", status: "processing" }];
  assert.equal(shouldPollDocuments({ documents: activeDocs, pollingDisabled: false }), true);
  assert.equal(shouldPollDocuments({ documents: activeDocs, pollingDisabled: true }), false);
  assert.equal(
    shouldPollDocuments({ documents: [{ id: "1", status: "indexed" }], pollingDisabled: false }),
    false
  );
});
