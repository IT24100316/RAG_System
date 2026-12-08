import { useCallback, useEffect, useRef, useState } from "react";
import { NavLink, Route, Routes, useLocation, useNavigate } from "react-router-dom";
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
  const location = useLocation();
  const isChatRoute = location.pathname === "/chat";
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
    <div
      className={`${
        isChatRoute ? "h-dvh overflow-hidden" : "min-h-dvh"
      } flex flex-col bg-[#EEF3FC] text-[#26324A]`}
    >
      <header className="border-b border-[#E7EBF5] bg-white/95 backdrop-blur sticky top-0 z-30 shrink-0">
        <div className="mx-auto max-w-[1440px] px-3 sm:px-6 py-2 sm:py-2.5 flex flex-wrap sm:flex-nowrap items-center justify-between gap-x-2 gap-y-1.5 sm:gap-4">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="h-8 w-8 sm:h-9 sm:w-9 shrink-0 rounded-xl bg-[#737FE8] flex items-center justify-center font-bold text-white shadow-2xs text-sm sm:text-base">
              R
            </div>
            <div className="min-w-0">
              <h1 className="text-sm sm:text-base font-semibold tracking-tight text-[#26324A] truncate">
                Agentic RAG
              </h1>
              <p className="hidden sm:block text-xs text-[#5A657D]">Knowledge Assistant</p>
            </div>
          </div>

          <nav className="order-3 w-full sm:order-none sm:w-auto flex items-center gap-1 sm:gap-2 overflow-x-auto pt-1.5 sm:pt-0 border-t border-[#E7EBF5]/80 sm:border-t-0">
            {navItems.map((item) => (
              <NavLink
                key={item.to}
                to={item.to}
                end={item.to === "/"}
                className={({ isActive }) =>
                  `whitespace-nowrap px-2.5 sm:px-3.5 py-1 sm:py-1.5 rounded-xl text-xs sm:text-sm font-medium transition-colors ${
                    isActive
                      ? "bg-[#737FE8] text-white"
                      : "text-[#26324A]/80 hover:bg-[#F7F8FD] hover:text-[#26324A]"
                  }`
                }
              >
                {item.label}
              </NavLink>
            ))}
          </nav>

          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            {authLoading ? (
              <span className="hidden sm:inline-flex rounded-full border border-[#E7EBF5] bg-[#F8FAFF] px-3 py-1 text-xs text-[#5A657D]">
                Checking session...
              </span>
            ) : isAuthenticated ? (
              <div className="flex items-center gap-1.5 sm:gap-2">
                <span
                  className="hidden md:inline-flex items-center gap-1.5 rounded-full border border-[#E7EBF5] bg-[#F8FAFF] px-3 py-1 text-xs text-[#26324A] max-w-[180px] truncate"
                  title={user?.email || ""}
                >
                  <span className="truncate">{user?.full_name || user?.email}</span>
                  {isAdmin && (
                    <span className="rounded bg-[#EEF1FD] px-1.5 py-0.5 text-[10px] font-semibold uppercase text-[#5663D1]">
                      Admin
                    </span>
                  )}
                </span>
                <button
                  type="button"
                  onClick={handleLogout}
                  className="rounded-xl border border-[#E7EBF5] bg-white px-2.5 py-1 text-xs font-medium text-[#26324A] hover:bg-[#F8FAFF] transition-colors cursor-pointer"
                >
                  Logout
                </button>
              </div>
            ) : (
              <div className="flex items-center gap-1.5">
                <NavLink
                  to="/login"
                  className={({ isActive }) =>
                    `rounded-xl px-2.5 py-1 text-xs font-medium transition-colors ${
                      isActive
                        ? "bg-[#737FE8] text-white"
                        : "border border-[#E7EBF5] bg-white text-[#26324A] hover:bg-[#F8FAFF]"
                    }`
                  }
                >
                  Sign In
                </NavLink>
                <NavLink
                  to="/register"
                  className={({ isActive }) =>
                    `hidden sm:inline-flex rounded-xl px-2.5 py-1 text-xs font-medium transition-colors ${
                      isActive
                        ? "bg-[#737FE8] text-white"
                        : "text-[#26324A]/80 hover:bg-[#F8FAFF] hover:text-[#26324A]"
                    }`
                  }
                >
                  Register
                </NavLink>
              </div>
            )}

            <span
              title={healthDisplay.headerLabel}
              className={`inline-flex items-center gap-1.5 sm:gap-2 rounded-full px-2 sm:px-3 py-1 text-xs font-medium border ${
                healthDisplay.overallStatus === "loading"
                  ? "border-[#E7EBF5] bg-[#F8FAFF] text-[#5A657D]"
                  : healthDisplay.overallStatus === "ok"
                    ? "border-emerald-200/80 bg-emerald-50/70 text-emerald-700"
                    : healthDisplay.overallStatus === "degraded"
                      ? "border-amber-200/80 bg-amber-50/70 text-amber-700"
                      : "border-rose-200/80 bg-rose-50/70 text-rose-700"
              }`}
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  healthDisplay.overallStatus === "loading"
                    ? "bg-slate-400 animate-pulse"
                    : healthDisplay.overallStatus === "ok"
                      ? "bg-emerald-500"
                      : healthDisplay.overallStatus === "degraded"
                        ? "bg-amber-500"
                        : "bg-rose-500"
                }`}
              />
              <span className="hidden sm:inline">{healthDisplay.headerLabel}</span>
            </span>
            <button
              type="button"
              onClick={checkHealth}
              disabled={health.loading}
              className="hidden sm:inline-flex rounded-xl border border-[#E7EBF5] bg-white px-2.5 py-1 text-xs font-medium text-[#5A657D] hover:text-[#26324A] hover:bg-[#F8FAFF] transition-colors disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
            >
              Refresh
            </button>
          </div>
        </div>
      </header>

      <main
        className={
          isChatRoute
            ? "flex-1 min-h-0 mx-auto w-full max-w-[1440px] px-2 sm:px-4 py-2 sm:py-3 flex flex-col"
            : "flex-1 mx-auto w-full max-w-7xl px-3 sm:px-6 py-5 sm:py-6"
        }
      >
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

      {!isChatRoute && (
        <footer className="border-t border-[#E7EBF5] bg-white/80 py-3.5 text-center text-xs text-[#5A657D]">
          Advanced Agentic Text-based RAG System
        </footer>
      )}
    </div>
  );
}
