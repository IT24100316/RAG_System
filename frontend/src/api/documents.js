import { ApiError, requestJson } from "./client.js";

export const MAX_UPLOAD_SIZE_MB = 20;
export const MAX_UPLOAD_SIZE_BYTES = MAX_UPLOAD_SIZE_MB * 1024 * 1024;
export const ACTIVE_DOCUMENT_STATUSES = new Set(["uploading", "uploaded", "processing"]);

export function isDocumentActive(status) {
  return ACTIVE_DOCUMENT_STATUSES.has(status);
}

export function validatePdfFile(file) {
  if (!file || typeof file.name !== "string") {
    return { valid: false, error: "Please select a PDF file to upload." };
  }
  const cleanName = file.name.trim();
  if (!cleanName.toLowerCase().endsWith(".pdf")) {
    return { valid: false, error: "Only .pdf files are supported." };
  }
  if (typeof file.size !== "number" || file.size <= 0) {
    return { valid: false, error: "Selected PDF file is empty." };
  }
  if (file.size > MAX_UPLOAD_SIZE_BYTES) {
    return {
      valid: false,
      error: `File exceeds maximum allowed size of ${MAX_UPLOAD_SIZE_MB} MB.`,
    };
  }
  return { valid: true, error: null };
}

function formatAdminError(status, detail) {
  if (status === 0) {
    return "Unable to reach the backend server. Please verify the API is running and try again.";
  }
  if (status === 400 || status === 422) {
    return detail || "Invalid document request. Please check your input and try again.";
  }
  if (status === 401) {
    return "Your session has expired. Please sign in again.";
  }
  if (status === 403) {
    return "Access denied. Administrator privileges are required to manage documents.";
  }
  if (status === 404) {
    return detail || "Document not found. It may have already been deleted.";
  }
  if (status === 409) {
    return detail || "Document is currently being processed or modified. Please wait and retry.";
  }
  if (status === 413) {
    return detail || `File exceeds maximum allowed size of ${MAX_UPLOAD_SIZE_MB} MB.`;
  }
  if (status === 502 || status === 503) {
    return detail || "Upstream storage or AI service error occurred. Please try again.";
  }
  if (status === 504) {
    return "The operation timed out while waiting for the AI service. The document status may still be updating—refresh the document list to check its actual state.";
  }
  if (status >= 500) {
    return "An unexpected server error occurred while managing documents. Please try again.";
  }
  return detail || `Request failed with HTTP ${status}.`;
}

function requireDocumentId(documentId) {
  const cleanId = typeof documentId === "string" ? documentId.trim() : "";
  if (!cleanId) {
    throw new ApiError("A valid document ID is required.", { status: 400 });
  }
  return encodeURIComponent(cleanId);
}

export async function listDocuments({ signal } = {}) {
  const payload = await requestJson("/api/admin/documents", {
    method: "GET",
    signal,
    formatError: formatAdminError,
  });

  if (!payload || !Array.isArray(payload.documents)) {
    throw new ApiError("Received an invalid document list format from the server.", {
      status: 500,
    });
  }

  return {
    documents: payload.documents,
    total: typeof payload.total === "number" ? payload.total : payload.documents.length,
  };
}

export async function getDocument(documentId, { signal } = {}) {
  const safeId = requireDocumentId(documentId);
  const payload = await requestJson(`/api/admin/documents/${safeId}`, {
    method: "GET",
    signal,
    formatError: formatAdminError,
  });

  if (!payload || typeof payload.id !== "string") {
    throw new ApiError("Received an invalid document response from the server.", {
      status: 500,
    });
  }

  return payload;
}

export async function uploadDocument(file, { signal } = {}) {
  const validation = validatePdfFile(file);
  if (!validation.valid) {
    throw new ApiError(validation.error, { status: 400 });
  }

  const formData = new FormData();
  formData.append("file", file);

  const payload = await requestJson("/api/admin/documents/upload", {
    method: "POST",
    body: formData,
    signal,
    formatError: formatAdminError,
  });

  if (!payload || typeof payload.id !== "string") {
    throw new ApiError("Received an invalid upload response from the server.", {
      status: 500,
    });
  }

  return payload;
}

export async function reindexDocument(documentId, { signal } = {}) {
  const safeId = requireDocumentId(documentId);
  const payload = await requestJson(`/api/admin/documents/${safeId}/reindex`, {
    method: "POST",
    signal,
    formatError: formatAdminError,
  });

  if (!payload || typeof payload.id !== "string") {
    throw new ApiError("Received an invalid re-index response from the server.", {
      status: 500,
    });
  }

  return payload;
}

export async function deleteDocument(documentId, { signal } = {}) {
  const safeId = requireDocumentId(documentId);
  const payload = await requestJson(`/api/admin/documents/${safeId}`, {
    method: "DELETE",
    signal,
    formatError: formatAdminError,
  });

  if (!payload || typeof payload.document_id !== "string") {
    throw new ApiError("Received an invalid delete response from the server.", {
      status: 500,
    });
  }

  return payload;
}
