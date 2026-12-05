import test from "node:test";
import assert from "node:assert/strict";

import {
  POLL_INTERVAL_MS,
  canDeleteDocument,
  canReindexDocument,
  computeDocumentMetrics,
  formatFileSize,
  formatTimestamp,
  getStatusBadgeMeta,
  hasActiveDocuments,
  removeDocumentFromList,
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
  }

  assert.equal(getStatusBadgeMeta(undefined).label, "Unknown");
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
