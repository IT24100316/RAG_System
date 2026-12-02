import { useCallback, useEffect, useState } from "react";
import { NavLink, Route, Routes } from "react-router-dom";
import Home from "./pages/Home.jsx";
import UserChat from "./pages/UserChat.jsx";
import AdminDashboard from "./pages/AdminDashboard.jsx";

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || "http://127.0.0.1:8000";

const navItems = [
  { to: "/", label: "Home" },
  { to: "/chat", label: "User Chat" },
  { to: "/admin", label: "Admin Dashboard" },
];

export default function App() {
  const [health, setHealth] = useState({
    loading: true,
    connected: false,
    error: null,
    data: null,
  });

  const checkHealth = useCallback(async () => {
    setHealth((prev) => ({ ...prev, loading: true, error: null }));
    try {
      const response = await fetch(`${API_BASE_URL}/api/health`);
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const data = await response.json();
      setHealth({
        loading: false,
        connected: data.status === "ok",
        error: null,
        data,
      });
    } catch (err) {
      setHealth({
        loading: false,
        connected: false,
        error: err instanceof Error ? err.message : "Unable to reach backend",
        data: null,
      });
    }
  }, []);

  useEffect(() => {
    checkHealth();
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

          <div className="flex items-center gap-2">
            <span
              className={`inline-flex items-center gap-2 rounded-full px-3 py-1 text-xs font-medium border ${
                health.loading
                  ? "border-slate-700 bg-slate-800 text-slate-300"
                  : health.connected
                    ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                    : "border-rose-500/30 bg-rose-500/10 text-rose-300"
              }`}
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  health.loading
                    ? "bg-slate-400 animate-pulse"
                    : health.connected
                      ? "bg-emerald-400"
                      : "bg-rose-400"
                }`}
              />
              {health.loading
                ? "Checking Backend..."
                : health.connected
                  ? "Backend Connected"
                  : "Backend Disconnected"}
            </span>
            <button
              type="button"
              onClick={checkHealth}
              className="rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-700 transition-colors cursor-pointer"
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
          <Route path="/chat" element={<UserChat />} />
          <Route path="/admin" element={<AdminDashboard />} />
        </Routes>
      </main>

      <footer className="border-t border-slate-800/80 py-4 text-center text-xs text-slate-500">
        Advanced Agentic Text-based RAG System · Phase 1 Project Setup
      </footer>
    </div>
  );
}
