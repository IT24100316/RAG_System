export default function AdminDashboard() {
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-2xl font-bold text-white">Admin Dashboard</h2>
          <p className="text-sm text-slate-400">
            Placeholder interface for Admin knowledge-base and PDF document management.
          </p>
        </div>
        <span className="rounded-full border border-slate-700 bg-slate-800 px-3 py-1 text-xs text-slate-300">
          Document Ingestion · Coming in Later Phases
        </span>
      </div>

      <section className="rounded-2xl border border-dashed border-slate-700 bg-slate-900/40 p-8 text-center">
        <p className="text-base font-medium text-slate-200">
          PDF Upload Area (Placeholder)
        </p>
        <p className="mt-2 text-sm text-slate-400 max-w-lg mx-auto">
          Admins will upload PDF files here in later phases. Files will be stored locally,
          chunked, embedded into Qdrant, and tracked in PostgreSQL.
        </p>
        <button
          type="button"
          disabled
          className="mt-4 rounded-xl border border-slate-700 bg-slate-800/60 px-4 py-2 text-sm font-medium text-slate-400 cursor-not-allowed"
        >
          Select PDF Document (Disabled in Phase 1)
        </button>
      </section>

      <section className="rounded-2xl border border-slate-800 bg-slate-900/60 p-6">
        <h3 className="text-base font-semibold text-white">Uploaded Documents</h3>
        <div className="mt-4 overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-slate-800 text-xs uppercase text-slate-400">
              <tr>
                <th className="py-2 pr-4">Document Name</th>
                <th className="py-2 pr-4">Pages</th>
                <th className="py-2 pr-4">Status</th>
                <th className="py-2">Actions</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td colSpan={4} className="py-6 text-center text-slate-500">
                  No documents yet. Document listing and cascade deletion will be implemented
                  in later phases.
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
