export default function UserChat() {
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-2xl font-bold text-white">User Chat</h2>
          <p className="text-sm text-slate-400">
            Placeholder interface for Normal User Q&amp;A and citation inspection.
          </p>
        </div>
        <span className="rounded-full border border-slate-700 bg-slate-800 px-3 py-1 text-xs text-slate-300">
          RAG Pipeline · Coming in Later Phases
        </span>
      </div>

      <div className="grid gap-6 lg:grid-cols-3">
        <div className="lg:col-span-2 rounded-2xl border border-slate-800 bg-slate-900/60 flex flex-col min-h-[380px]">
          <div className="flex-1 p-6 flex items-center justify-center text-center">
            <div className="max-w-md space-y-2">
              <p className="text-base font-medium text-slate-200">
                Chat workspace placeholder
              </p>
              <p className="text-sm text-slate-400">
                In later phases, users will ask questions here and receive grounded answers
                retrieved from admin-uploaded PDFs via LangGraph and Gemini.
              </p>
            </div>
          </div>

          <div className="border-t border-slate-800 p-4 flex gap-3">
            <input
              type="text"
              disabled
              placeholder="Ask a question about uploaded documents (enabled in Phase 2+)..."
              className="flex-1 rounded-xl border border-slate-700 bg-slate-950 px-4 py-2.5 text-sm text-slate-400 placeholder:text-slate-600 cursor-not-allowed"
            />
            <button
              type="button"
              disabled
              className="rounded-xl bg-indigo-600/40 px-4 py-2.5 text-sm font-medium text-slate-300 cursor-not-allowed"
            >
              Send
            </button>
          </div>
        </div>

        <aside className="rounded-2xl border border-slate-800 bg-slate-900/60 p-6">
          <h3 className="text-sm font-semibold text-white">Source References</h3>
          <p className="mt-2 text-xs text-slate-400 leading-relaxed">
            Retrieved PDF filenames and exact page numbers supporting each answer will be
            displayed in this panel once retrieval is implemented.
          </p>
        </aside>
      </div>
    </div>
  );
}
