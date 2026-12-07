import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  MAX_UPLOAD_SIZE_MB,
  deleteDocument,
  listDocuments,
  reindexDocument,
  uploadDocument,
  validatePdfFile,
} from "../api/documents.js";
import {
  POLL_INTERVAL_MS,
  canDeleteDocument,
  canReindexDocument,
  classifyDocumentError,
  computeDocumentMetrics,
  formatFileSize,
  formatTimestamp,
  getStatusBadgeMeta,
  removeDocumentFromList,
  shouldPollDocuments,
  upsertDocumentInList,
} from "../utils/documentHelpers.js";

function StatusBadge({ status }) {
  const { label, badgeClass, dotClass } = getStatusBadgeMeta(status);
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium ${badgeClass}`}
    >
      <span className={`h-1.5 w-1.5 rounded-full ${dotClass}`} />
      {label}
    </span>
  );
}

export default function AdminDashboard() {
  const [documents, setDocuments] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [errorMessage, setErrorMessage] = useState(null);
  const [errorKind, setErrorKind] = useState(null);
  const [accessDeniedError, setAccessDeniedError] = useState(null);
  const [pollingDisabled, setPollingDisabled] = useState(false);

  const [selectedFile, setSelectedFile] = useState(null);
  const [isDragging, setIsDragging] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const [uploadError, setUploadError] = useState(null);
  const [uploadErrorKind, setUploadErrorKind] = useState(null);
  const [uploadSuccess, setUploadSuccess] = useState(null);

  const [pendingActions, setPendingActions] = useState({});
  const [confirmDeleteDoc, setConfirmDeleteDoc] = useState(null);
  const [actionError, setActionError] = useState(null);
  const [actionErrorKind, setActionErrorKind] = useState(null);
  const [actionSuccess, setActionSuccess] = useState(null);

  const inFlightRef = useRef(false);
  const uploadInFlightRef = useRef(false);
  const pendingActionIdsRef = useRef(new Set());
  const fileInputRef = useRef(null);
  const abortControllerRef = useRef(null);
  const isMountedRef = useRef(true);

  const fetchDocuments = useCallback(async ({ background = false } = {}) => {
    if (inFlightRef.current) {
      return;
    }

    const controller = new AbortController();
    inFlightRef.current = true;
    abortControllerRef.current = controller;

    if (!background) {
      setIsRefreshing(true);
      setErrorMessage(null);
      setErrorKind(null);
      setAccessDeniedError(null);
      setPollingDisabled(false);
    }

    try {
      const data = await listDocuments({ signal: controller.signal });
      if (!isMountedRef.current) {
        return;
      }
      setDocuments(data.documents);
      setErrorMessage(null);
      setErrorKind(null);
      setAccessDeniedError(null);
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        return;
      }
      if (!isMountedRef.current) {
        return;
      }
      const classified = classifyDocumentError(
        err,
        "Unable to load documents from the backend."
      );
      if (classified.shouldStopPolling) {
        setPollingDisabled(true);
      }
      if (classified.isForbidden) {
        setAccessDeniedError(classified.message);
        setErrorMessage(null);
        setErrorKind(null);
      } else {
        setErrorMessage(classified.message);
        setErrorKind(classified.kind);
      }
    } finally {
      if (abortControllerRef.current === controller) {
        inFlightRef.current = false;
        abortControllerRef.current = null;
        if (isMountedRef.current) {
          setIsLoading(false);
          setIsRefreshing(false);
        }
      }
    }
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    fetchDocuments();

    return () => {
      isMountedRef.current = false;
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
      inFlightRef.current = false;
    };
  }, [fetchDocuments]);

  const pollingActive = shouldPollDocuments({ documents, pollingDisabled });

  useEffect(() => {
    if (!pollingActive) {
      return undefined;
    }

    const intervalId = setInterval(() => {
      fetchDocuments({ background: true });
    }, POLL_INTERVAL_MS);

    return () => {
      clearInterval(intervalId);
    };
  }, [pollingActive, fetchDocuments]);

  const metrics = computeDocumentMetrics(documents);

  function resetFileInput() {
    if (fileInputRef.current) {
      fileInputRef.current.value = "";
    }
  }

  function handleFileSelection(file) {
    setUploadError(null);
    setUploadSuccess(null);

    if (!file) {
      setSelectedFile(null);
      return;
    }

    const validation = validatePdfFile(file);
    if (!validation.valid) {
      setSelectedFile(null);
      resetFileInput();
      setUploadError(validation.error);
      return;
    }

    setSelectedFile(file);
  }

  function handleClearSelectedFile() {
    if (isUploading) {
      return;
    }
    setSelectedFile(null);
    setUploadError(null);
    resetFileInput();
  }

  async function handleUpload() {
    if (uploadInFlightRef.current || isUploading || !selectedFile) {
      return;
    }

    const validation = validatePdfFile(selectedFile);
    if (!validation.valid) {
      setUploadError(validation.error);
      return;
    }

    uploadInFlightRef.current = true;
    setIsUploading(true);
    setUploadError(null);
    setUploadErrorKind(null);
    setUploadSuccess(null);

    try {
      const uploadedDoc = await uploadDocument(selectedFile);
      if (!isMountedRef.current) {
        return;
      }
      setSelectedFile(null);
      resetFileInput();
      setDocuments((prev) => upsertDocumentInList(prev, uploadedDoc));
      setUploadSuccess(
        `Uploaded "${uploadedDoc.filename}" (status: ${uploadedDoc.status}). Background ingestion has started.`
      );
      await fetchDocuments({ background: true });
    } catch (err) {
      if (!isMountedRef.current) {
        return;
      }
      const classified = classifyDocumentError(err, "Failed to upload PDF document.");
      if (classified.shouldStopPolling) {
        setPollingDisabled(true);
      }
      if (classified.isForbidden) {
        setAccessDeniedError(classified.message);
      } else {
        setUploadError(classified.message);
        setUploadErrorKind(classified.kind);
      }
      if (classified.shouldRefreshList) {
        await fetchDocuments({ background: true });
      }
    } finally {
      uploadInFlightRef.current = false;
      if (isMountedRef.current) {
        setIsUploading(false);
      }
    }
  }

  function setDocumentPendingAction(docId, action) {
    setPendingActions((prev) => {
      if (action === null) {
        const next = { ...prev };
        delete next[docId];
        return next;
      }
      return { ...prev, [docId]: action };
    });
  }

  async function handleReindex(doc) {
    if (!doc || pendingActionIdsRef.current.has(doc.id) || !canReindexDocument(doc)) {
      return;
    }

    pendingActionIdsRef.current.add(doc.id);
    setDocumentPendingAction(doc.id, "reindex");
    setActionError(null);
    setActionErrorKind(null);
    setActionSuccess(null);

    try {
      const updatedDoc = await reindexDocument(doc.id);
      if (!isMountedRef.current) {
        return;
      }
      setDocuments((prev) =>
        prev.map((item) => (item.id === updatedDoc.id ? updatedDoc : item))
      );
      setActionSuccess(
        `Re-indexing started for "${updatedDoc.filename}" (status: ${updatedDoc.status}).`
      );
      await fetchDocuments({ background: true });
    } catch (err) {
      if (!isMountedRef.current) {
        return;
      }
      const classified = classifyDocumentError(
        err,
        `Failed to re-index "${doc.filename}".`
      );
      if (classified.shouldStopPolling) {
        setPollingDisabled(true);
      }
      if (classified.isForbidden) {
        setAccessDeniedError(classified.message);
      } else {
        setActionError(classified.message);
        setActionErrorKind(classified.kind);
      }
      if (classified.shouldRefreshList) {
        await fetchDocuments({ background: true });
      }
    } finally {
      pendingActionIdsRef.current.delete(doc.id);
      if (isMountedRef.current) {
        setDocumentPendingAction(doc.id, null);
      }
    }
  }

  async function handleConfirmDelete() {
    const doc = confirmDeleteDoc;
    if (!doc || pendingActionIdsRef.current.has(doc.id) || !canDeleteDocument(doc)) {
      return;
    }

    setConfirmDeleteDoc(null);
    pendingActionIdsRef.current.add(doc.id);
    setDocumentPendingAction(doc.id, "delete");
    setActionError(null);
    setActionErrorKind(null);
    setActionSuccess(null);

    try {
      const result = await deleteDocument(doc.id);
      if (!isMountedRef.current) {
        return;
      }
      setDocuments((prev) => removeDocumentFromList(prev, doc.id));
      setActionSuccess(
        result.detail || `Deleted "${doc.filename}" and its associated resources.`
      );
      await fetchDocuments({ background: true });
    } catch (err) {
      if (!isMountedRef.current) {
        return;
      }
      const classified = classifyDocumentError(
        err,
        `Failed to delete "${doc.filename}".`
      );
      if (classified.shouldStopPolling) {
        setPollingDisabled(true);
      }
      if (classified.isForbidden) {
        setAccessDeniedError(classified.message);
      } else {
        setActionError(classified.message);
        setActionErrorKind(classified.kind);
      }
      if (classified.shouldRefreshList) {
        await fetchDocuments({ background: true });
      }
    } finally {
      pendingActionIdsRef.current.delete(doc.id);
      if (isMountedRef.current) {
        setDocumentPendingAction(doc.id, null);
      }
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-2xl font-bold text-white">Admin Dashboard</h2>
          <p className="text-sm text-slate-400">
            Monitor uploaded PDFs, ingestion progress, and knowledge-base readiness.
          </p>
        </div>
        <div className="flex items-center gap-2">
          {pollingActive && (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/30 bg-amber-500/10 px-3 py-1 text-xs font-medium text-amber-200">
              <span className="h-1.5 w-1.5 rounded-full bg-amber-400 animate-pulse" />
              Auto-refreshing
            </span>
          )}
          <span className="rounded-full border border-slate-700 bg-slate-800 px-3 py-1 text-xs text-slate-300">
            Document Ingestion · Live Status
          </span>
        </div>
      </div>

      {accessDeniedError && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-sm text-rose-200"
        >
          <div>
            <p className="font-medium text-rose-100">Access Denied (403)</p>
            <p className="mt-0.5 text-xs text-rose-200/90">{accessDeniedError}</p>
          </div>
          <div className="flex items-center gap-2">
            <Link
              to="/"
              className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 transition-colors"
            >
              Back to Home
            </Link>
            <Link
              to="/chat"
              className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-500 transition-colors"
            >
              Open User Chat
            </Link>
          </div>
        </div>
      )}

      <section className="grid grid-cols-2 gap-4 lg:grid-cols-4" aria-label="Document summary metrics">
        <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-4">
          <p className="text-xs font-medium uppercase tracking-wide text-slate-400">
            Total Documents
          </p>
          <p className="mt-2 text-2xl font-bold text-white">{metrics.total}</p>
        </div>
        <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-4">
          <p className="text-xs font-medium uppercase tracking-wide text-slate-400">
            Indexed
          </p>
          <p className="mt-2 text-2xl font-bold text-emerald-400">{metrics.indexed}</p>
        </div>
        <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-4">
          <p className="text-xs font-medium uppercase tracking-wide text-slate-400">
            Processing
          </p>
          <p className="mt-2 text-2xl font-bold text-amber-300">{metrics.processing}</p>
        </div>
        <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-4">
          <p className="text-xs font-medium uppercase tracking-wide text-slate-400">
            Failed
          </p>
          <p className="mt-2 text-2xl font-bold text-rose-400">{metrics.failed}</p>
        </div>
      </section>

      <section
        onDragOver={(e) => {
          e.preventDefault();
          if (!isUploading) {
            setIsDragging(true);
          }
        }}
        onDragLeave={() => setIsDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setIsDragging(false);
          if (isUploading) {
            return;
          }
          const droppedFile = e.dataTransfer?.files?.[0] || null;
          handleFileSelection(droppedFile);
        }}
        className={`rounded-2xl border border-dashed p-6 sm:p-8 transition-colors ${
          isDragging
            ? "border-indigo-400 bg-indigo-500/10"
            : "border-slate-700 bg-slate-900/40"
        }`}
      >
        <div className="flex flex-col items-center text-center">
          <p className="text-base font-medium text-slate-100">Upload PDF Document</p>
          <p className="mt-1.5 text-sm text-slate-400 max-w-lg">
            Select or drop a text-based <code className="text-slate-300">.pdf</code> file (max{" "}
            {MAX_UPLOAD_SIZE_MB} MB). Uploaded files are stored privately and queued for
            chunking and Qdrant indexing.
          </p>

          <input
            ref={fileInputRef}
            type="file"
            accept=".pdf,application/pdf"
            disabled={isUploading}
            aria-label="Select PDF file"
            onChange={(e) => handleFileSelection(e.target.files?.[0] || null)}
            className="hidden"
          />

          <div className="mt-4 flex flex-wrap items-center justify-center gap-3">
            <button
              type="button"
              disabled={isUploading}
              onClick={() => fileInputRef.current?.click()}
              className="rounded-xl border border-slate-700 bg-slate-800 px-4 py-2 text-sm font-medium text-slate-200 hover:bg-slate-700 transition-colors disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
            >
              {selectedFile ? "Choose Another PDF" : "Select PDF Document"}
            </button>

            {selectedFile && (
              <>
                <button
                  type="button"
                  disabled={isUploading}
                  onClick={handleUpload}
                  className="rounded-xl bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500 transition-colors disabled:bg-indigo-600/40 disabled:text-slate-300 disabled:cursor-not-allowed cursor-pointer"
                >
                  {isUploading ? "Uploading PDF..." : "Upload PDF"}
                </button>
                <button
                  type="button"
                  disabled={isUploading}
                  onClick={handleClearSelectedFile}
                  className="rounded-xl border border-slate-700 bg-slate-900 px-3 py-2 text-sm font-medium text-slate-300 hover:bg-slate-800 transition-colors disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                >
                  Clear
                </button>
              </>
            )}
          </div>

          {selectedFile && (
            <div className="mt-4 inline-flex flex-wrap items-center gap-2 rounded-xl border border-slate-800 bg-slate-950/70 px-4 py-2 text-xs text-slate-200">
              <span className="font-medium text-white break-all">{selectedFile.name}</span>
              <span className="text-slate-500">·</span>
              <span className="text-slate-400">{formatFileSize(selectedFile.size)}</span>
            </div>
          )}

          {isUploading && (
            <div className="mt-4 flex items-center gap-2 text-xs text-indigo-300" aria-live="polite">
              <span className="h-2 w-2 rounded-full bg-indigo-400 animate-ping" />
              <span>Uploading PDF to private storage and queuing ingestion...</span>
            </div>
          )}
        </div>

        {uploadError && (
          <div
            role="alert"
            className="mt-5 flex items-start justify-between gap-3 rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-left text-sm text-rose-200"
          >
            <div>
              <p className="font-medium text-rose-100">
                {uploadErrorKind === "timeout" ? "Upload status pending (504)" : "Upload failed"}
              </p>
              <p className="mt-0.5 text-xs text-rose-200/90">{uploadError}</p>
            </div>
            <div className="flex items-center gap-2">
              {uploadErrorKind === "timeout" && (
                <button
                  type="button"
                  onClick={() => fetchDocuments()}
                  className="rounded-lg border border-rose-500/30 px-2 py-1 text-xs text-rose-100 hover:bg-rose-500/20 cursor-pointer"
                >
                  Refresh List
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setUploadError(null);
                  setUploadErrorKind(null);
                }}
                className="rounded-lg border border-rose-500/30 px-2 py-1 text-xs text-rose-200 hover:bg-rose-500/20 cursor-pointer"
              >
                Dismiss
              </button>
            </div>
          </div>
        )}

        {uploadSuccess && (
          <div
            role="status"
            className="mt-5 flex items-start justify-between gap-3 rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-4 py-3 text-left text-sm text-emerald-200"
          >
            <div>
              <p className="font-medium text-emerald-100">Upload complete</p>
              <p className="mt-0.5 text-xs text-emerald-200/90">{uploadSuccess}</p>
            </div>
            <button
              type="button"
              onClick={() => setUploadSuccess(null)}
              className="rounded-lg border border-emerald-500/30 px-2 py-1 text-xs text-emerald-200 hover:bg-emerald-500/20 cursor-pointer"
            >
              Dismiss
            </button>
          </div>
        )}
      </section>

      {errorMessage && (
        <div
          role="alert"
          className="flex items-start justify-between gap-3 rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-sm text-rose-200"
        >
          <div>
            <p className="font-medium text-rose-100">
              {errorKind === "timeout"
                ? "Document list request timed out (504)"
                : "Failed to load documents"}
            </p>
            <p className="mt-0.5 text-xs text-rose-200/90">{errorMessage}</p>
          </div>
          <div className="flex items-center gap-2">
            {errorKind === "timeout" && (
              <button
                type="button"
                onClick={() => fetchDocuments()}
                className="rounded-lg border border-rose-500/30 px-2 py-1 text-xs text-rose-100 hover:bg-rose-500/20 cursor-pointer"
              >
                Retry
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setErrorMessage(null);
                setErrorKind(null);
              }}
              className="rounded-lg border border-rose-500/30 px-2 py-1 text-xs text-rose-200 hover:bg-rose-500/20 cursor-pointer"
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      {actionError && (
        <div
          role="alert"
          className="flex items-start justify-between gap-3 rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-sm text-rose-200"
        >
          <div>
            <p className="font-medium text-rose-100">
              {actionErrorKind === "timeout"
                ? "Document action timed out (504)"
                : "Document action failed"}
            </p>
            <p className="mt-0.5 text-xs text-rose-200/90">{actionError}</p>
          </div>
          <div className="flex items-center gap-2">
            {actionErrorKind === "timeout" && (
              <button
                type="button"
                onClick={() => fetchDocuments()}
                className="rounded-lg border border-rose-500/30 px-2 py-1 text-xs text-rose-100 hover:bg-rose-500/20 cursor-pointer"
              >
                Refresh List
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setActionError(null);
                setActionErrorKind(null);
              }}
              className="rounded-lg border border-rose-500/30 px-2 py-1 text-xs text-rose-200 hover:bg-rose-500/20 cursor-pointer"
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      {actionSuccess && (
        <div
          role="status"
          className="flex items-start justify-between gap-3 rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-4 py-3 text-sm text-emerald-200"
        >
          <div>
            <p className="font-medium text-emerald-100">Document action complete</p>
            <p className="mt-0.5 text-xs text-emerald-200/90">{actionSuccess}</p>
          </div>
          <button
            type="button"
            onClick={() => setActionSuccess(null)}
            className="rounded-lg border border-emerald-500/30 px-2 py-1 text-xs text-emerald-200 hover:bg-emerald-500/20 cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      <section className="rounded-2xl border border-slate-800 bg-slate-900/60 p-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-base font-semibold text-white">Uploaded Documents</h3>
            <p className="text-xs text-slate-400">
              Showing {documents.length} {documents.length === 1 ? "document" : "documents"}
            </p>
          </div>
          <button
            type="button"
            onClick={() => fetchDocuments()}
            disabled={isLoading || isRefreshing}
            className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 transition-colors disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
          >
            {isRefreshing ? "Refreshing..." : "Refresh"}
          </button>
        </div>

        <div className="mt-4 overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-slate-800 text-xs uppercase text-slate-400">
              <tr>
                <th className="py-2.5 pr-4">Document</th>
                <th className="py-2.5 pr-4">Size</th>
                <th className="py-2.5 pr-4">Pages</th>
                <th className="py-2.5 pr-4">Chunks</th>
                <th className="py-2.5 pr-4">Status</th>
                <th className="py-2.5 pr-4">Created</th>
                <th className="py-2.5 pr-4">Updated</th>
                <th className="py-2.5 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {isLoading && documents.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-8 text-center text-slate-400">
                    Loading documents...
                  </td>
                </tr>
              ) : documents.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-8 text-center text-slate-400">
                    No documents uploaded yet. Uploaded PDFs will appear here once ingested.
                  </td>
                </tr>
              ) : (
                documents.map((doc) => {
                  const pendingAction = pendingActions[doc.id] || null;
                  const isReindexAllowed = canReindexDocument(doc) && !pendingAction;
                  const isDeleteAllowed = canDeleteDocument(doc) && !pendingAction;

                  return (
                    <tr key={doc.id} className="align-top hover:bg-slate-950/40">
                      <td className="py-3 pr-4">
                        <p className="font-medium text-slate-100 break-all">{doc.filename}</p>
                        {doc.error_message && (
                          <p className="mt-1 text-xs text-rose-300 break-words">
                            Error: {doc.error_message}
                          </p>
                        )}
                      </td>
                      <td className="py-3 pr-4 whitespace-nowrap text-slate-300">
                        {formatFileSize(doc.file_size_bytes)}
                      </td>
                      <td className="py-3 pr-4 whitespace-nowrap text-slate-300">
                        {doc.page_count ?? "—"}
                      </td>
                      <td className="py-3 pr-4 whitespace-nowrap text-slate-300">
                        {typeof doc.chunk_count === "number" ? doc.chunk_count : "—"}
                      </td>
                      <td className="py-3 pr-4 whitespace-nowrap">
                        <StatusBadge status={doc.status} />
                      </td>
                      <td className="py-3 pr-4 whitespace-nowrap text-xs text-slate-400">
                        {formatTimestamp(doc.created_at)}
                      </td>
                      <td className="py-3 pr-4 whitespace-nowrap text-xs text-slate-400">
                        {formatTimestamp(doc.updated_at)}
                      </td>
                      <td className="py-3 whitespace-nowrap text-right">
                        <div className="inline-flex items-center justify-end gap-2">
                          <button
                            type="button"
                            disabled={!isReindexAllowed}
                            onClick={() => handleReindex(doc)}
                            title={
                              doc.has_stored_file === false
                                ? "Stored PDF is missing"
                                : !canReindexDocument(doc)
                                  ? `Cannot re-index while ${doc.status}`
                                  : "Re-index document"
                            }
                            className="rounded-lg border border-indigo-500/30 bg-indigo-500/10 px-2.5 py-1 text-xs font-medium text-indigo-300 hover:bg-indigo-500/20 transition-colors disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                          >
                            {pendingAction === "reindex" ? "Re-indexing..." : "Re-index"}
                          </button>
                          <button
                            type="button"
                            disabled={!isDeleteAllowed}
                            onClick={() => {
                              setActionError(null);
                              setConfirmDeleteDoc(doc);
                            }}
                            title={
                              !canDeleteDocument(doc)
                                ? `Cannot delete while ${doc.status}`
                                : "Delete document"
                            }
                            className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-1 text-xs font-medium text-rose-300 hover:bg-rose-500/20 transition-colors disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                          >
                            {pendingAction === "delete" ? "Deleting..." : "Delete"}
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>

      {confirmDeleteDoc && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="confirm-delete-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4 backdrop-blur-sm"
        >
          <div className="w-full max-w-md rounded-2xl border border-slate-800 bg-slate-900 p-6 shadow-xl space-y-4">
            <h3 id="confirm-delete-title" className="text-base font-semibold text-white">
              Confirm Document Deletion
            </h3>
            <p className="text-sm text-slate-300 leading-relaxed">
              Are you sure you want to permanently delete{" "}
              <span className="font-medium text-white break-all">
                {confirmDeleteDoc.filename}
              </span>
              ? This will remove the document record, its stored PDF, and all associated
              vector embeddings.
            </p>
            <div className="flex items-center justify-end gap-3 pt-2">
              <button
                type="button"
                onClick={() => setConfirmDeleteDoc(null)}
                className="rounded-xl border border-slate-700 bg-slate-800 px-4 py-2 text-sm font-medium text-slate-200 hover:bg-slate-700 transition-colors cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmDelete}
                className="rounded-xl bg-rose-600 px-4 py-2 text-sm font-medium text-white hover:bg-rose-500 transition-colors cursor-pointer"
              >
                Confirm Delete
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
