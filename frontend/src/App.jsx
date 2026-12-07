import { useCallback, useEffect, useRef, useState } from "react";
import { NavLink, Route, Routes, useNavigate } from "react-router-dom";
import Home from "./pages/Home.jsx";
import UserChat from "./pages/UserChat.jsx";
import AdminDashboard from "./pages/AdminDashboard.jsx";
import Login from "./pages/Login.jsx";
import Register from "./pages/Register.jsx";
import ProtectedRoute from "./components/ProtectedRoute.jsx";
import RequireAdmin from "./components/RequireAdmin.jsx";
import GuestRoute from "./components/GuestRoute.jsx";
import { useAuth } from "./context/AuthContext.jsx";
import { getVisibleNavItems } from "./utils/routeHelpers.js";
import { deriveHealthDisplayState } from "./utils/healthHelpers.js";
import { fetchSystemHealth } from "./api/health.js";
import { API_BASE_URL } from "./api/client.js";

export default function App() {
  const {
    user,
    loading: authLoading,
    isAuthenticated,
    isAdmin,
    logout,
  } = useAuth();
  const navigate = useNavigate();
  const logoutInFlightRef = useRef(false);

  const [health, setHealth] = useState({
    loading: true,
    error: null,
    data: null,
  });
  const healthAbortRef = useRef(null);
  const healthMountedRef = useRef(true);

  const navItems = getVisibleNavItems({ isAuthenticated, isAdmin });
  const healthDisplay = deriveHealthDisplayState(health);

  function handleLogout() {
    if (logoutInFlightRef.current) {
      return;
    }
    logoutInFlightRef.current = true;
    try {
      logout();
      navigate("/login", { replace: true });
    } finally {
      logoutInFlightRef.current = false;
    }
  }

  const checkHealth = useCallback(async () => {
    healthAbortRef.current?.abort();
    const controller = new AbortController();
    healthAbortRef.current = controller;

    setHealth({
      loading: true,
      error: null,
      data: null,
    });

    try {
      const data = await fetchSystemHealth({ signal: controller.signal });
      if (!healthMountedRef.current || healthAbortRef.current !== controller) {
        return;
      }
      setHealth({
        loading: false,
        error: null,
        data,
      });
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        return;
      }
      if (!healthMountedRef.current || healthAbortRef.current !== controller) {
        return;
      }
      setHealth({
        loading: false,
        error: err instanceof Error ? err.message : "Unable to reach Node.js backend",
        data: null,
      });
    } finally {
      if (healthAbortRef.current === controller) {
        healthAbortRef.current = null;
      }
    }
  }, []);

  useEffect(() => {
    healthMountedRef.current = true;
    checkHealth();
    return () => {
      healthMountedRef.current = false;
      healthAbortRef.current?.abort();
      healthAbortRef.current = null;
    };
  }, [checkHealth]);

  return (
    <div className="min-h-screen flex flex-col bg-slate-950 text-slate-100">
      <header className="border-b border-slate-800 bg-slate-900/80 backdrop-blur">
        <div className="mx-auto max-w-6xl px-4 sm:px-6 py-3 flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="h-9 w-9 rounded-lg bg-indigo-600 flex items-center justify-center font-bold text-white shadow-sm">
              R
            </div>
            <div>
              <h1 className="text-base font-semibold tracking-tight text-white">
                Agentic RAG System
              </h1>
              <p className="text-xs text-slate-400">Phase 1 Foundation</p>
            </div>
          </div>

          <nav className="flex items-center gap-1 sm:gap-2">
            {navItems.map((item) => (
              <NavLink
                key={item.to}
                to={item.to}
                end={item.to === "/"}
                className={({ isActive }) =>
                  `px-3 py-1.5 rounded-lg text-sm font-medium transition-colors ${
                    isActive
                      ? "bg-indigo-600 text-white"
                      : "text-slate-300 hover:bg-slate-800 hover:text-white"
                  }`
                }
              >
                {item.label}
              </NavLink>
            ))}
          </nav>

          <div className="flex flex-wrap items-center gap-2">
            {authLoading ? (
              <span className="rounded-full border border-slate-700 bg-slate-800 px-3 py-1 text-xs text-slate-400">
                Checking session...
              </span>
            ) : isAuthenticated ? (
              <div className="flex items-center gap-2">
                <span
                  className="inline-flex items-center gap-1.5 rounded-full border border-slate-700 bg-slate-800/80 px-3 py-1 text-xs text-slate-200 max-w-[200px] truncate"
                  title={user?.email || ""}
                >
                  <span className="truncate">{user?.full_name || user?.email}</span>
                  {isAdmin && (
                    <span className="rounded bg-indigo-500/20 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-indigo-300">
                      Admin
                    </span>
                  )}
                </span>
                <button
                  type="button"
                  onClick={handleLogout}
                  className="rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1 text-xs font-medium text-slate-200 hover:bg-slate-700 transition-colors cursor-pointer"
                >
                  Logout
                </button>
              </div>
            ) : (
              <div className="flex items-center gap-1.5">
                <NavLink
                  to="/login"
                  className={({ isActive }) =>
                    `rounded-lg px-2.5 py-1 text-xs font-medium transition-colors ${
                      isActive
                        ? "bg-indigo-600 text-white"
                        : "border border-slate-700 bg-slate-800 text-slate-200 hover:bg-slate-700"
                    }`
                  }
                >
                  Sign In
                </NavLink>
                <NavLink
                  to="/register"
                  className={({ isActive }) =>
                    `rounded-lg px-2.5 py-1 text-xs font-medium transition-colors ${
                      isActive
                        ? "bg-indigo-600 text-white"
                        : "text-slate-300 hover:bg-slate-800 hover:text-white"
                    }`
                  }
                >
                  Register
                </NavLink>
              </div>
            )}

            <span
              className={`inline-flex items-center gap-2 rounded-full px-3 py-1 text-xs font-medium border ${
                healthDisplay.overallStatus === "loading"
                  ? "border-slate-700 bg-slate-800 text-slate-300"
                  : healthDisplay.overallStatus === "ok"
                    ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                    : healthDisplay.overallStatus === "degraded"
                      ? "border-amber-500/30 bg-amber-500/10 text-amber-300"
                      : "border-rose-500/30 bg-rose-500/10 text-rose-300"
              }`}
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  healthDisplay.overallStatus === "loading"
                    ? "bg-slate-400 animate-pulse"
                    : healthDisplay.overallStatus === "ok"
                      ? "bg-emerald-400"
                      : healthDisplay.overallStatus === "degraded"
                        ? "bg-amber-400"
                        : "bg-rose-400"
                }`}
              />
              {healthDisplay.headerLabel}
            </span>
            <button
              type="button"
              onClick={checkHealth}
              disabled={health.loading}
              className="rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-700 transition-colors disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
            >
              Refresh
            </button>
          </div>
        </div>
      </header>

      <main className="flex-1 mx-auto w-full max-w-6xl px-4 sm:px-6 py-8">
        <Routes>
          <Route
            path="/"
            element={<Home health={health} apiBaseUrl={API_BASE_URL} onRefresh={checkHealth} />}
          />
          <Route
            path="/chat"
            element={
              <ProtectedRoute>
                <UserChat />
              </ProtectedRoute>
            }
          />
          <Route
            path="/admin"
            element={
              <RequireAdmin>
                <AdminDashboard />
              </RequireAdmin>
            }
          />
          <Route
            path="/login"
            element={
              <GuestRoute>
                <Login />
              </GuestRoute>
            }
          />
          <Route
            path="/register"
            element={
              <GuestRoute>
                <Register />
              </GuestRoute>
            }
          />
        </Routes>
      </main>

      <footer className="border-t border-slate-800/80 py-4 text-center text-xs text-slate-500">
        Advanced Agentic Text-based RAG System · Phase 1 Project Setup
      </footer>
    </div>
  );
}
