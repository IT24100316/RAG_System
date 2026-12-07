export default function AuthLoadingScreen({ message = "Verifying your session..." }) {
  return (
    <div
      role="status"
      aria-live="polite"
      className="mx-auto my-12 max-w-md rounded-2xl border border-slate-800 bg-slate-900/60 p-6 text-center"
    >
      <div className="mx-auto h-3 w-3 rounded-full bg-indigo-400 animate-ping" />
      <p className="mt-4 text-sm font-medium text-slate-200">{message}</p>
      <p className="mt-1 text-xs text-slate-400">
        Please wait while authentication state is checked.
      </p>
    </div>
  );
}
