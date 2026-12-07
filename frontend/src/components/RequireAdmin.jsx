import { Link, Navigate, useLocation } from "react-router-dom";

import { useAuth } from "../context/AuthContext.jsx";
import { evaluateRequireAdmin } from "../utils/routeHelpers.js";
import AuthLoadingScreen from "./AuthLoadingScreen.jsx";

export default function RequireAdmin({ children }) {
  const { loading, isAuthenticated, isAdmin } = useAuth();
  const location = useLocation();

  const decision = evaluateRequireAdmin({
    loading,
    isAuthenticated,
    isAdmin,
    location,
  });

  if (decision.action === "loading") {
    return <AuthLoadingScreen />;
  }

  if (decision.action === "redirect") {
    return <Navigate to={decision.to} replace state={decision.state} />;
  }

  if (decision.action === "unauthorized") {
    return (
      <div
        role="alert"
        className="mx-auto my-8 max-w-lg rounded-2xl border border-rose-500/30 bg-rose-500/10 p-6 sm:p-8 text-center"
      >
        <h2 className="text-xl font-bold text-white">Administrator Access Required</h2>
        <p className="mt-2 text-sm text-rose-200/90">
          Your account does not have administrator privileges to access this page.
        </p>
        <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
          <Link
            to="/"
            className="rounded-xl border border-slate-700 bg-slate-800 px-4 py-2 text-sm font-medium text-slate-200 hover:bg-slate-700 transition-colors"
          >
            Back to Home
          </Link>
          <Link
            to="/chat"
            className="rounded-xl bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500 transition-colors"
          >
            Open User Chat
          </Link>
        </div>
      </div>
    );
  }

  return children;
}
