import { Link } from "react-router-dom";
import { deriveHealthDisplayState } from "../utils/healthHelpers.js";

function StatusBadge({ status }) {
  const isConnected = status === "connected";
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium border ${
        isConnected
          ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
          : "border-amber-500/30 bg-amber-500/10 text-amber-300"
      }`}
    >
      <span
        className={`h-1.5 w-1.5 rounded-full ${
          isConnected ? "bg-emerald-400" : "bg-amber-400"
        }`}
      />
      {isConnected ? "Connected" : "Unavailable"}
    </span>
  );
}

function OverallHealthBadge({ overallStatus, summaryLabel }) {
  const styleClass =
    overallStatus === "loading"
      ? "border-slate-700 bg-slate-800 text-slate-300"
      : overallStatus === "ok"
        ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
        : overallStatus === "degraded"
          ? "border-amber-500/30 bg-amber-500/10 text-amber-300"
          : "border-rose-500/30 bg-rose-500/10 text-rose-300";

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
    <div className="space-y-8">
      <section className="rounded-2xl border border-slate-800 bg-slate-900/60 p-6 sm:p-8">
        <span className="inline-block rounded-full bg-indigo-500/10 border border-indigo-500/30 px-3 py-1 text-xs font-medium text-indigo-300">
          Phase 1 · Foundation Ready
        </span>
        <h2 className="mt-4 text-2xl sm:text-3xl font-bold text-white tracking-tight">
          Advanced Agentic Text-based RAG System
        </h2>
        <p className="mt-2 max-w-3xl text-sm sm:text-base text-slate-300 leading-relaxed">
          A shared knowledge-base assistant where administrators manage PDF documents and
          normal users ask grounded questions with exact document and page references.
        </p>

        <div className="mt-6 flex flex-wrap gap-3">
          <Link
            to="/chat"
            className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500 transition-colors"
          >
            Open User Chat
          </Link>
          <Link
            to="/admin"
            className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-sm font-medium text-slate-200 hover:bg-slate-700 transition-colors"
          >
            Open Admin Dashboard
          </Link>
        </div>
      </section>

      <section className="rounded-2xl border border-slate-800 bg-slate-900/60 p-6">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2.5">
              <h3 className="text-lg font-semibold text-white">System Health Status</h3>
              <OverallHealthBadge
                overallStatus={healthDisplay.overallStatus}
                summaryLabel={healthDisplay.summaryLabel}
              />
            </div>
            <p className="text-xs text-slate-400">
              Endpoint: <code>{apiBaseUrl}/api/health</code>
            </p>
          </div>
          <button
            type="button"
            onClick={onRefresh}
            disabled={health?.loading}
            className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 transition-colors disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
          >
            {health?.loading ? "Checking..." : "Re-check Connections"}
          </button>
        </div>

        {healthDisplay.overallStatus === "loading" ? (
          <div
            role="status"
            aria-live="polite"
            className="flex items-center gap-2.5 rounded-xl border border-slate-800 bg-slate-950/60 p-4 text-sm text-slate-300"
          >
            <span className="h-2 w-2 rounded-full bg-indigo-400 animate-ping" />
            <span>Checking backend, database, AI service, and vector store connections...</span>
          </div>
        ) : healthDisplay.overallStatus === "error" ? (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-rose-500/30 bg-rose-500/10 p-4 text-sm text-rose-200"
          >
            <div>
              <p className="font-medium">Node.js API backend is not reachable.</p>
              <p className="mt-1 text-xs text-rose-300/90">
                Verify the Node.js API server is running on <code>{apiBaseUrl}</code> and retry.
                {healthDisplay.error ? ` (${healthDisplay.error})` : ""}
              </p>
            </div>
            <button
              type="button"
              onClick={onRefresh}
              className="rounded-lg border border-rose-500/40 bg-rose-500/20 px-3 py-1.5 text-xs font-medium text-rose-100 hover:bg-rose-500/30 transition-colors cursor-pointer"
            >
              Retry
            </button>
          </div>
        ) : (
          <div className="space-y-4">
            {healthDisplay.overallStatus === "degraded" && (
              <div
                role="status"
                className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3.5 text-xs text-amber-200"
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
                  className={`rounded-xl border p-4 ${
                    service.status === "connected"
                      ? "border-slate-800 bg-slate-950/60"
                      : "border-amber-500/30 bg-amber-500/5"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-medium text-white">{service.label}</span>
                    <StatusBadge status={service.status} />
                  </div>
                  <p className="mt-2 text-xs text-slate-400 break-words">{service.detail}</p>
                  {service.collectionConfig && (
                    <p className="mt-2 text-[11px] text-slate-500">
                      Collection: <code>{service.collectionConfig.collection_name}</code> (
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
        <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-6">
          <h3 className="text-base font-semibold text-white">Normal User Capabilities (Planned)</h3>
          <ul className="mt-3 space-y-2 text-sm text-slate-300 list-disc list-inside">
            <li>Ask natural-language questions over the shared knowledge base.</li>
            <li>Receive grounded answers synthesized by Gemini & LangGraph.</li>
            <li>Inspect source document names and page number references.</li>
          </ul>
        </div>

        <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-6">
          <h3 className="text-base font-semibold text-white">Admin Capabilities (Planned)</h3>
          <ul className="mt-3 space-y-2 text-sm text-slate-300 list-disc list-inside">
            <li>Upload PDF documents into the shared knowledge base.</li>
            <li>Monitor indexed documents and page metadata.</li>
            <li>Delete documents with full cleanup across storage, Qdrant, and PostgreSQL.</li>
          </ul>
        </div>
      </section>
    </div>
  );
}
