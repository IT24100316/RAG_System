import { Link } from "react-router-dom";

function StatusBadge({ status }) {
  const isConnected = status === "connected";
  return (
    <span
      className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium border ${
        isConnected
          ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
          : "border-amber-500/30 bg-amber-500/10 text-amber-300"
      }`}
    >
      {isConnected ? "Connected" : "Unavailable"}
    </span>
  );
}

export default function Home({ health, apiBaseUrl, onRefresh }) {
  const services = health.data?.services;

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
          <div>
            <h3 className="text-lg font-semibold text-white">System Health Status</h3>
            <p className="text-xs text-slate-400">
              Endpoint: <code>{apiBaseUrl}/api/health</code>
            </p>
          </div>
          <button
            type="button"
            onClick={onRefresh}
            className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 transition-colors cursor-pointer"
          >
            Re-check Connections
          </button>
        </div>

        {health.loading ? (
          <p className="text-sm text-slate-400">Checking backend services...</p>
        ) : !health.connected ? (
          <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-4 text-sm text-rose-200">
            <p className="font-medium">FastAPI backend is not reachable.</p>
            <p className="mt-1 text-xs text-rose-300/90">
              Start the backend server on <code>{apiBaseUrl}</code> and click Refresh.
              {health.error ? ` (${health.error})` : ""}
            </p>
          </div>
        ) : (
          <div className="grid gap-4 md:grid-cols-3">
            <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-4">
              <div className="flex items-center justify-between">
                <span className="text-sm font-medium text-white">FastAPI Backend</span>
                <StatusBadge status={services?.backend?.status} />
              </div>
              <p className="mt-2 text-xs text-slate-400">{services?.backend?.detail}</p>
            </div>

            <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-4">
              <div className="flex items-center justify-between">
                <span className="text-sm font-medium text-white">PostgreSQL</span>
                <StatusBadge status={services?.postgresql?.status} />
              </div>
              <p className="mt-2 text-xs text-slate-400 break-words">
                {services?.postgresql?.detail}
              </p>
            </div>

            <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-4">
              <div className="flex items-center justify-between">
                <span className="text-sm font-medium text-white">Qdrant Vector DB</span>
                <StatusBadge status={services?.qdrant?.status} />
              </div>
              <p className="mt-2 text-xs text-slate-400 break-words">
                {services?.qdrant?.detail}
              </p>
              {services?.qdrant?.collection_config && (
                <p className="mt-2 text-[11px] text-slate-500">
                  Planned collection: <code>{services.qdrant.collection_config.collection_name}</code>{" "}
                  ({services.qdrant.collection_config.vector_size}d,{" "}
                  {services.qdrant.collection_config.distance_metric})
                </p>
              )}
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
