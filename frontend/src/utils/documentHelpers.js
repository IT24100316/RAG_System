import { isDocumentActive } from "../api/documents.js";

export const POLL_INTERVAL_MS = 2500;

export function computeDocumentMetrics(documents) {
  const list = Array.isArray(documents) ? documents : [];
  let indexed = 0;
  let processing = 0;
  let failed = 0;

  for (const doc of list) {
    const status = doc?.status;
    if (status === "indexed") {
      indexed += 1;
    } else if (status === "failed") {
      failed += 1;
    } else if (isDocumentActive(status)) {
      processing += 1;
    }
  }

  return {
    total: list.length,
    indexed,
    processing,
    failed,
  };
}

export function hasActiveDocuments(documents) {
  if (!Array.isArray(documents)) {
    return false;
  }
  return documents.some((doc) => isDocumentActive(doc?.status));
}

export function getStatusBadgeMeta(status) {
  switch (status) {
    case "uploading":
      return {
        label: "Uploading",
        badgeClass: "border-sky-500/30 bg-sky-500/10 text-sky-300",
        dotClass: "bg-sky-400 animate-pulse",
      };
    case "uploaded":
      return {
        label: "Uploaded",
        badgeClass: "border-indigo-500/30 bg-indigo-500/10 text-indigo-300",
        dotClass: "bg-indigo-400 animate-pulse",
      };
    case "processing":
      return {
        label: "Processing",
        badgeClass: "border-amber-500/30 bg-amber-500/10 text-amber-300",
        dotClass: "bg-amber-400 animate-pulse",
      };
    case "indexed":
      return {
        label: "Indexed",
        badgeClass: "border-emerald-500/30 bg-emerald-500/10 text-emerald-300",
        dotClass: "bg-emerald-400",
      };
    case "failed":
      return {
        label: "Failed",
        badgeClass: "border-rose-500/30 bg-rose-500/10 text-rose-300",
        dotClass: "bg-rose-400",
      };
    default:
      return {
        label: typeof status === "string" && status.trim() ? status.trim() : "Unknown",
        badgeClass: "border-slate-600 bg-slate-800 text-slate-300",
        dotClass: "bg-slate-400",
      };
  }
}

export function formatFileSize(bytes) {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) {
    return "—";
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

const ACTION_ELIGIBLE_STATUSES = new Set(["uploaded", "indexed", "failed"]);

export function canReindexDocument(doc) {
  if (!doc || !ACTION_ELIGIBLE_STATUSES.has(doc.status)) {
    return false;
  }
  return doc.has_stored_file !== false;
}

export function canDeleteDocument(doc) {
  return Boolean(doc && ACTION_ELIGIBLE_STATUSES.has(doc.status));
}

export function upsertDocumentInList(documents, doc) {
  const list = Array.isArray(documents) ? documents : [];
  if (!doc || !doc.id) {
    return list;
  }
  return [doc, ...list.filter((item) => item.id !== doc.id)];
}

export function removeDocumentFromList(documents, documentId) {
  const list = Array.isArray(documents) ? documents : [];
  if (!documentId) {
    return list;
  }
  return list.filter((item) => item.id !== documentId);
}

export function formatTimestamp(value) {
  if (!value) {
    return "—";
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "—";
  }
  return date.toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}
