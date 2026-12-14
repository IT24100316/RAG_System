import { useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";

import { useAuth } from "../context/AuthContext.jsx";
import {
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  executeRegisterSubmission,
} from "../utils/authFormHelpers.js";

export default function Register() {
  const { register } = useAuth();
  const navigate = useNavigate();

  const [fullName, setFullName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [fieldErrors, setFieldErrors] = useState({});
  const [apiError, setApiError] = useState(null);
  const [successMessage, setSuccessMessage] = useState(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const inFlightRef = useRef(false);

  async function handleSubmit(event) {
    event.preventDefault();

    await executeRegisterSubmission({
      fullName,
      email,
      password,
      confirmPassword,
      register,
      onSuccessNavigate: ({ registeredEmail, successMessage: message }) =>
        navigate("/login", {
          replace: true,
          state: { registeredEmail, successMessage: message },
        }),
      inFlightRef,
      setIsSubmitting,
      setFieldErrors,
      setApiError,
      setSuccessMessage,
    });
  }

  return (
    <div className="mx-auto w-full max-w-md py-4">
      <section className="rounded-3xl border border-[#E7EBF5] bg-white p-6 sm:p-8 shadow-[0_6px_24px_rgba(38,50,74,0.05)]">
        <div className="space-y-1.5">
          <h2 className="text-2xl font-bold tracking-tight text-[#26324A]">Create Account</h2>
          <p className="text-sm text-[#5A657D]">
            Register a user account to ask grounded questions over the knowledge base.
          </p>
        </div>

        {successMessage && (
          <div
            role="status"
            className="mt-5 rounded-xl border border-emerald-200 bg-emerald-50/80 px-4 py-3 text-sm text-emerald-800"
          >
            {successMessage}
          </div>
        )}

        {apiError && (
          <div
            role="alert"
            className="mt-5 flex items-start justify-between gap-3 rounded-xl border border-rose-200 bg-rose-50/80 px-4 py-3 text-sm text-rose-800"
          >
            <div>
              <p className="font-medium text-rose-900">Registration failed</p>
              <p className="mt-0.5 text-xs text-rose-700">{apiError}</p>
            </div>
            <button
              type="button"
              onClick={() => setApiError(null)}
              className="rounded-lg border border-rose-200 bg-white px-2 py-1 text-xs text-rose-700 hover:bg-rose-50 cursor-pointer"
            >
              Dismiss
            </button>
          </div>
        )}

        <form onSubmit={handleSubmit} noValidate className="mt-6 space-y-4">
          <div className="space-y-1.5">
            <label htmlFor="register-full-name" className="block text-sm font-medium text-[#26324A]">
              Full name
            </label>
            <input
              id="register-full-name"
              name="fullName"
              type="text"
              autoComplete="name"
              value={fullName}
              onChange={(e) => {
                setFullName(e.target.value);
                if (fieldErrors.fullName) {
                  setFieldErrors((prev) => ({ ...prev, fullName: undefined }));
                }
              }}
              disabled={isSubmitting}
              aria-invalid={Boolean(fieldErrors.fullName)}
              aria-describedby={fieldErrors.fullName ? "register-full-name-error" : undefined}
              placeholder="Jane Doe"
              className="w-full rounded-xl border border-[#DCE2FA] bg-[#F8FAFF] px-4 py-2.5 text-sm text-[#26324A] placeholder:text-[#5A657D] focus:border-[#737FE8] focus:bg-white focus:outline-none disabled:opacity-60 disabled:cursor-not-allowed"
            />
            {fieldErrors.fullName && (
              <p id="register-full-name-error" className="text-xs text-rose-700">
                {fieldErrors.fullName}
              </p>
            )}
          </div>

          <div className="space-y-1.5">
            <label htmlFor="register-email" className="block text-sm font-medium text-[#26324A]">
              Email address
            </label>
            <input
              id="register-email"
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
              aria-describedby={fieldErrors.email ? "register-email-error" : undefined}
              placeholder="you@example.com"
              className="w-full rounded-xl border border-[#DCE2FA] bg-[#F8FAFF] px-4 py-2.5 text-sm text-[#26324A] placeholder:text-[#5A657D] focus:border-[#737FE8] focus:bg-white focus:outline-none disabled:opacity-60 disabled:cursor-not-allowed"
            />
            {fieldErrors.email && (
              <p id="register-email-error" className="text-xs text-rose-700">
                {fieldErrors.email}
              </p>
            )}
          </div>

          <div className="space-y-1.5">
            <label htmlFor="register-password" className="block text-sm font-medium text-[#26324A]">
              Password
            </label>
            <div className="relative">
              <input
                id="register-password"
                name="password"
                type={showPassword ? "text" : "password"}
                autoComplete="new-password"
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value);
                  if (fieldErrors.password) {
                    setFieldErrors((prev) => ({ ...prev, password: undefined }));
                  }
                }}
                disabled={isSubmitting}
                aria-invalid={Boolean(fieldErrors.password)}
                aria-describedby={
                  fieldErrors.password ? "register-password-error" : "register-password-hint"
                }
                placeholder="At least 8 characters"
                className="w-full rounded-xl border border-[#DCE2FA] bg-[#F8FAFF] px-4 py-2.5 pr-16 text-sm text-[#26324A] placeholder:text-[#5A657D] focus:border-[#737FE8] focus:bg-white focus:outline-none disabled:opacity-60 disabled:cursor-not-allowed"
              />
              <button
                type="button"
                onClick={() => setShowPassword((prev) => !prev)}
                disabled={isSubmitting}
                aria-pressed={showPassword}
                aria-label={showPassword ? "Hide password" : "Show password"}
                className="absolute inset-y-0 right-2 my-auto h-7 rounded-lg px-2 text-xs font-medium text-[#5A657D] hover:bg-[#EEF1FD] hover:text-[#26324A] transition-colors disabled:opacity-50 cursor-pointer"
              >
                {showPassword ? "Hide" : "Show"}
              </button>
            </div>
            {fieldErrors.password ? (
              <p id="register-password-error" className="text-xs text-rose-700">
                {fieldErrors.password}
              </p>
            ) : (
              <p id="register-password-hint" className="text-xs text-[#5A657D]">
                Must be {MIN_PASSWORD_LENGTH}–{MAX_PASSWORD_LENGTH} characters and not blank.
              </p>
            )}
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor="register-confirm-password"
              className="block text-sm font-medium text-[#26324A]"
            >
              Confirm password
            </label>
            <div className="relative">
              <input
                id="register-confirm-password"
                name="confirmPassword"
                type={showConfirmPassword ? "text" : "password"}
                autoComplete="new-password"
                value={confirmPassword}
                onChange={(e) => {
                  setConfirmPassword(e.target.value);
                  if (fieldErrors.confirmPassword) {
                    setFieldErrors((prev) => ({ ...prev, confirmPassword: undefined }));
                  }
                }}
                disabled={isSubmitting}
                aria-invalid={Boolean(fieldErrors.confirmPassword)}
                aria-describedby={
                  fieldErrors.confirmPassword ? "register-confirm-password-error" : undefined
                }
                placeholder="Re-enter your password"
                className="w-full rounded-xl border border-[#DCE2FA] bg-[#F8FAFF] px-4 py-2.5 pr-16 text-sm text-[#26324A] placeholder:text-[#5A657D] focus:border-[#737FE8] focus:bg-white focus:outline-none disabled:opacity-60 disabled:cursor-not-allowed"
              />
              <button
                type="button"
                onClick={() => setShowConfirmPassword((prev) => !prev)}
                disabled={isSubmitting}
                aria-pressed={showConfirmPassword}
                aria-label={showConfirmPassword ? "Hide confirm password" : "Show confirm password"}
                className="absolute inset-y-0 right-2 my-auto h-7 rounded-lg px-2 text-xs font-medium text-[#5A657D] hover:bg-[#EEF1FD] hover:text-[#26324A] transition-colors disabled:opacity-50 cursor-pointer"
              >
                {showConfirmPassword ? "Hide" : "Show"}
              </button>
            </div>
            {fieldErrors.confirmPassword && (
              <p id="register-confirm-password-error" className="text-xs text-rose-700">
                {fieldErrors.confirmPassword}
              </p>
            )}
          </div>

          <button
            type="submit"
            disabled={isSubmitting}
            className="w-full rounded-xl bg-[#737FE8] px-4 py-2.5 text-sm font-medium text-white hover:bg-[#6470DE] transition-colors disabled:bg-[#8E9BE8] disabled:text-white disabled:cursor-not-allowed cursor-pointer"
          >
            {isSubmitting ? "Creating account..." : "Create Account"}
          </button>
        </form>

        <p className="mt-6 text-center text-sm text-[#5A657D]">
          Already have an account?{" "}
          <Link
            to="/login"
            className="font-medium text-[#5663D1] hover:text-[#4350BE] transition-colors"
          >
            Sign in
          </Link>
        </p>
      </section>
    </div>
  );
}
