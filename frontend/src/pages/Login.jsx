import { useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";

import { useAuth } from "../context/AuthContext.jsx";
import { executeLoginSubmission } from "../utils/authFormHelpers.js";
import { sanitizeReturnTo } from "../utils/routeHelpers.js";

export default function Login() {
  const { login } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();

  const initialEmail =
    typeof location.state?.registeredEmail === "string"
      ? location.state.registeredEmail
      : "";
  const registrationBanner =
    typeof location.state?.successMessage === "string"
      ? location.state.successMessage
      : null;
  const sessionExpiredNotice =
    location.state?.sessionExpired === true
      ? "Your session expired. Please sign in again."
      : null;
  const returnTo = sanitizeReturnTo(location.state?.from, "/");

  const [email, setEmail] = useState(initialEmail);
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [fieldErrors, setFieldErrors] = useState({});
  const [apiError, setApiError] = useState(sessionExpiredNotice);
  const [successMessage, setSuccessMessage] = useState(registrationBanner);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const inFlightRef = useRef(false);

  async function handleSubmit(event) {
    event.preventDefault();

    await executeLoginSubmission({
      email,
      password,
      login,
      onSuccessNavigate: () => navigate(returnTo, { replace: true }),
      inFlightRef,
      setIsSubmitting,
      setFieldErrors,
      setApiError,
      setSuccessMessage,
    });
  }

  return (
    <div className="mx-auto w-full max-w-md py-4">
      <section className="rounded-2xl border border-slate-800 bg-slate-900/60 p-6 sm:p-8 shadow-sm">
        <div className="space-y-1.5">
          <h2 className="text-2xl font-bold tracking-tight text-white">Sign In</h2>
          <p className="text-sm text-slate-400">
            Access the knowledge-base chat and administration tools.
          </p>
        </div>

        {successMessage && (
          <div
            role="status"
            className="mt-5 rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-4 py-3 text-sm text-emerald-200"
          >
            {successMessage}
          </div>
        )}

        {apiError && (
          <div
            role="alert"
            className="mt-5 flex items-start justify-between gap-3 rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-sm text-rose-200"
          >
            <div>
              <p className="font-medium text-rose-100">Sign in failed</p>
              <p className="mt-0.5 text-xs text-rose-200/90">{apiError}</p>
            </div>
            <button
              type="button"
              onClick={() => setApiError(null)}
              className="rounded-lg border border-rose-500/30 px-2 py-1 text-xs text-rose-200 hover:bg-rose-500/20 cursor-pointer"
            >
              Dismiss
            </button>
          </div>
        )}

        <form onSubmit={handleSubmit} noValidate className="mt-6 space-y-4">
          <div className="space-y-1.5">
            <label htmlFor="login-email" className="block text-sm font-medium text-slate-200">
              Email address
            </label>
            <input
              id="login-email"
              name="email"
              type="email"
              autoComplete="email"
              value={email}
              onChange={(e) => {
                setEmail(e.target.value);
                if (fieldErrors.email) {
                  setFieldErrors((prev) => ({ ...prev, email: undefined }));
                }
              }}
              disabled={isSubmitting}
              aria-invalid={Boolean(fieldErrors.email)}
              aria-describedby={fieldErrors.email ? "login-email-error" : undefined}
              placeholder="you@example.com"
              className="w-full rounded-xl border border-slate-700 bg-slate-950 px-4 py-2.5 text-sm text-slate-100 placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none disabled:opacity-60 disabled:cursor-not-allowed"
            />
            {fieldErrors.email && (
              <p id="login-email-error" className="text-xs text-rose-300">
                {fieldErrors.email}
              </p>
            )}
          </div>

          <div className="space-y-1.5">
            <label htmlFor="login-password" className="block text-sm font-medium text-slate-200">
              Password
            </label>
            <div className="relative">
              <input
                id="login-password"
                name="password"
                type={showPassword ? "text" : "password"}
                autoComplete="current-password"
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value);
                  if (fieldErrors.password) {
                    setFieldErrors((prev) => ({ ...prev, password: undefined }));
                  }
                }}
                disabled={isSubmitting}
                aria-invalid={Boolean(fieldErrors.password)}
                aria-describedby={fieldErrors.password ? "login-password-error" : undefined}
                placeholder="Enter your password"
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-4 py-2.5 pr-16 text-sm text-slate-100 placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none disabled:opacity-60 disabled:cursor-not-allowed"
              />
              <button
                type="button"
                onClick={() => setShowPassword((prev) => !prev)}
                disabled={isSubmitting}
                aria-pressed={showPassword}
                aria-label={showPassword ? "Hide password" : "Show password"}
                className="absolute inset-y-0 right-2 my-auto h-7 rounded-lg px-2 text-xs font-medium text-slate-400 hover:bg-slate-800 hover:text-slate-200 transition-colors disabled:opacity-50 cursor-pointer"
              >
                {showPassword ? "Hide" : "Show"}
              </button>
            </div>
            {fieldErrors.password && (
              <p id="login-password-error" className="text-xs text-rose-300">
                {fieldErrors.password}
              </p>
            )}
          </div>

          <button
            type="submit"
            disabled={isSubmitting}
            className="w-full rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-medium text-white hover:bg-indigo-500 transition-colors disabled:bg-indigo-600/40 disabled:text-slate-300 disabled:cursor-not-allowed cursor-pointer"
          >
            {isSubmitting ? "Signing in..." : "Sign In"}
          </button>
        </form>

        <p className="mt-6 text-center text-sm text-slate-400">
          Don&apos;t have an account?{" "}
          <Link
            to="/register"
            className="font-medium text-indigo-400 hover:text-indigo-300 transition-colors"
          >
            Create an account
          </Link>
        </p>
      </section>
    </div>
  );
}
