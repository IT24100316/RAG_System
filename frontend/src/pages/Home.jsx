import { Link } from "react-router-dom";
import { deriveHealthDisplayState } from "../utils/healthHelpers.js";

function StatusBadge({ status }) {
  const isConnected = status === "connected";
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium border ${
        isConnected
          ? "border-emerald-200 bg-emerald-50 text-emerald-700"
          : "border-amber-200 bg-amber-50 text-amber-800"
      }`}
    >
      <span
        className={`h-1.5 w-1.5 rounded-full ${
          isConnected ? "bg-emerald-500" : "bg-amber-500"
        }`}
      />
      {isConnected ? "Connected" : "Unavailable"}
    </span>
  );
}

function OverallHealthBadge({ overallStatus, summaryLabel }) {
  const styleClass =
    overallStatus === "loading"
      ? "border-[#E7EBF5] bg-[#F8FAFF] text-[#5A657D]"
      : overallStatus === "ok"
        ? "border-emerald-200 bg-emerald-50 text-emerald-700"
        : overallStatus === "degraded"
          ? "border-amber-200 bg-amber-50 text-amber-800"
          : "border-rose-200 bg-rose-50 text-rose-700";

  return (
    <span
      className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium ${styleClass}`}
    >
      {summaryLabel}
    </span>
  );
}

export default function Home({ health, apiBaseUrl, onRefresh }) {
  const healthDisplay = deriveHealthDisplayState(health);

  return (
    <div className="space-y-6">
      <section className="rounded-3xl border border-[#E7EBF5] bg-white p-6 sm:p-8 shadow-[0_6px_24px_rgba(38,50,74,0.04)]">
        <span className="inline-block rounded-full bg-[#EEF1FD] border border-[#DCE2FA] px-3 py-1 text-xs font-medium text-[#5663D1]">
          Agentic RAG Workspace
        </span>
        <h2 className="mt-4 text-2xl sm:text-3xl font-bold text-[#26324A] tracking-tight">
          Advanced Agentic Text-based RAG System
        </h2>
        <p className="mt-2 max-w-3xl text-sm sm:text-base text-[#5A657D] leading-relaxed">
          A shared knowledge-base assistant where administrators manage PDF documents and
          normal users ask grounded questions with exact document and page references.
        </p>

        <div className="mt-6 flex flex-wrap gap-3">
          <Link
            to="/chat"
            className="rounded-xl bg-[#737FE8] px-4 py-2.5 text-sm font-medium text-white hover:bg-[#6470DE] transition-colors shadow-2xs"
          >
            Open User Chat
          </Link>
          <Link
            to="/admin"
            className="rounded-xl border border-[#DCE2FA] bg-[#F8FAFF] px-4 py-2.5 text-sm font-medium text-[#26324A] hover:bg-[#EEF1FD] transition-colors"
          >
            Open Admin Dashboard
          </Link>
        </div>
      </section>

      <section className="rounded-3xl border border-[#E7EBF5] bg-white p-6 shadow-[0_6px_24px_rgba(38,50,74,0.04)]">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2.5">
              <h3 className="text-lg font-semibold text-[#26324A]">System Health Status</h3>
              <OverallHealthBadge
                overallStatus={healthDisplay.overallStatus}
                summaryLabel={healthDisplay.summaryLabel}
              />
            </div>
            <p className="text-xs text-[#5A657D]">
              Endpoint: <code className="text-[#26324A]">{apiBaseUrl}/api/health</code>
            </p>
          </div>
          <button
            type="button"
            onClick={onRefresh}
            disabled={health?.loading}
            className="rounded-xl border border-[#E7EBF5] bg-[#F8FAFF] px-3 py-1.5 text-xs font-medium text-[#26324A] hover:bg-[#EEF1FD] transition-colors disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
          >
            {health?.loading ? "Checking..." : "Re-check Connections"}
          </button>
        </div>

        {healthDisplay.overallStatus === "loading" ? (
          <div
            role="status"
            aria-live="polite"
            className="flex items-center gap-2.5 rounded-2xl border border-[#E7EBF5] bg-[#F8FAFF] p-4 text-sm text-[#5A657D]"
          >
            <span className="h-2 w-2 rounded-full bg-[#737FE8] animate-ping" />
            <span>Checking backend, database, AI service, and vector store connections...</span>
          </div>
        ) : healthDisplay.overallStatus === "error" ? (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-rose-200 bg-rose-50/80 p-4 text-sm text-rose-800"
          >
            <div>
              <p className="font-medium text-rose-900">Node.js API backend is not reachable.</p>
              <p className="mt-1 text-xs text-rose-700">
                Verify the Node.js API server is running on <code>{apiBaseUrl}</code> and retry.
                {healthDisplay.error ? ` (${healthDisplay.error})` : ""}
              </p>
            </div>
            <button
              type="button"
              onClick={onRefresh}
              className="rounded-xl border border-rose-200 bg-white px-3 py-1.5 text-xs font-medium text-rose-700 hover:bg-rose-50 transition-colors cursor-pointer"
            >
              Retry
            </button>
          </div>
        ) : (
          <div className="space-y-4">
            {healthDisplay.overallStatus === "degraded" && (
              <div
                role="status"
                className="rounded-2xl border border-amber-200 bg-amber-50/80 p-3.5 text-xs text-amber-800"
              >
                <span className="font-semibold">System Degraded:</span>{" "}
                {healthDisplay.unavailableLabels.length > 0
                  ? `${healthDisplay.unavailableLabels.join(", ")} currently unavailable.`
                  : "One or more system services are currently unavailable."}
              </div>
            )}

            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              {healthDisplay.services.map((service) => (
                <div
                  key={service.key}
                  className={`rounded-2xl border p-4 ${
                    service.status === "connected"
                      ? "border-[#E7EBF5] bg-[#F8FAFF]"
                      : "border-amber-200 bg-amber-50/60"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-semibold text-[#26324A]">{service.label}</span>
                    <StatusBadge status={service.status} />
                  </div>
                  <p className="mt-2 text-xs text-[#5A657D] break-words">{service.detail}</p>
                  {service.collectionConfig && (
                    <p className="mt-2 text-[11px] text-[#5A657D]">
                      Collection: <code className="text-[#26324A]">{service.collectionConfig.collection_name}</code> (
                      {service.collectionConfig.vector_size}d,{" "}
                      {service.collectionConfig.distance_metric})
                    </p>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </section>

      <section className="grid gap-4 md:grid-cols-2">
        <div className="rounded-3xl border border-[#E7EBF5] bg-white p-6 shadow-[0_6px_24px_rgba(38,50,74,0.04)]">
          <h3 className="text-base font-semibold text-[#26324A]">User Capabilities</h3>
          <ul className="mt-3 space-y-2 text-sm text-[#5A657D] list-disc list-inside">
            <li>Ask natural-language questions over the shared knowledge base.</li>
            <li>Receive grounded answers synthesized by Gemini & LangGraph.</li>
            <li>Inspect source document names and page number references.</li>
          </ul>
        </div>

        <div className="rounded-3xl border border-[#E7EBF5] bg-white p-6 shadow-[0_6px_24px_rgba(38,50,74,0.04)]">
          <h3 className="text-base font-semibold text-[#26324A]">Admin Capabilities</h3>
          <ul className="mt-3 space-y-2 text-sm text-[#5A657D] list-disc list-inside">
            <li>Upload PDF documents into the shared knowledge base.</li>
            <li>Monitor indexed documents and page metadata.</li>
            <li>Delete documents with full cleanup across storage, Qdrant, and PostgreSQL.</li>
          </ul>
        </div>
      </section>
    </div>
  );
}
