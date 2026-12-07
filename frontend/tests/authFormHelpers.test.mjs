import test from "node:test";
import assert from "node:assert/strict";

import {
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  executeLoginSubmission,
  executeRegisterSubmission,
  validateLoginForm,
  validateRegisterForm,
} from "../src/utils/authFormHelpers.js";

test("validateLoginForm validates email format and password presence/length", () => {
  const empty = validateLoginForm({ email: "", password: "" });
  assert.equal(empty.valid, false);
  assert.ok(empty.errors.email);
  assert.ok(empty.errors.password);

  const badEmail = validateLoginForm({ email: "not-an-email", password: "secret" });
  assert.equal(badEmail.valid, false);
  assert.match(badEmail.errors.email, /invalid email/i);

  const longPassword = validateLoginForm({
    email: "user@example.com",
    password: "a".repeat(MAX_PASSWORD_LENGTH + 1),
  });
  assert.equal(longPassword.valid, false);
  assert.ok(longPassword.errors.password);

  const valid = validateLoginForm({
    email: "  User@Example.COM ",
    password: "p",
  });
  assert.equal(valid.valid, true);
  assert.deepEqual(valid.errors, {});
  assert.equal(valid.values.email, "user@example.com");
  assert.equal(valid.values.password, "p");
});

test("validateRegisterForm enforces fullName, email, backend password policy, and confirmPassword", () => {
  const empty = validateRegisterForm({
    fullName: "   ",
    email: "bad",
    password: "short",
    confirmPassword: "",
  });
  assert.equal(empty.valid, false);
  assert.ok(empty.errors.fullName);
  assert.ok(empty.errors.email);
  assert.match(empty.errors.password, new RegExp(`${MIN_PASSWORD_LENGTH}`));
  assert.ok(empty.errors.confirmPassword);

  const blankPassword = validateRegisterForm({
    fullName: "Jane Doe",
    email: "jane@example.com",
    password: "        ",
    confirmPassword: "        ",
  });
  assert.equal(blankPassword.valid, false);
  assert.match(blankPassword.errors.password, /blank or whitespace/i);

  const tooLongPassword = validateRegisterForm({
    fullName: "Jane Doe",
    email: "jane@example.com",
    password: "a".repeat(MAX_PASSWORD_LENGTH + 1),
    confirmPassword: "a".repeat(MAX_PASSWORD_LENGTH + 1),
  });
  assert.equal(tooLongPassword.valid, false);
  assert.ok(tooLongPassword.errors.password);

  const mismatch = validateRegisterForm({
    fullName: "Jane Doe",
    email: "jane@example.com",
    password: "password123",
    confirmPassword: "password456",
  });
  assert.equal(mismatch.valid, false);
  assert.match(mismatch.errors.confirmPassword, /do not match/i);

  const valid = validateRegisterForm({
    fullName: "  Jane Doe  ",
    email: "  Jane@Example.com ",
    password: "password123",
    confirmPassword: "password123",
  });
  assert.equal(valid.valid, true);
  assert.deepEqual(valid.errors, {});
  assert.deepEqual(valid.values, {
    fullName: "Jane Doe",
    email: "jane@example.com",
    password: "password123",
  });
});

test("executeLoginSubmission handles success, navigation, loading, duplicate submit, and API errors", async () => {
  let loginCalls = 0;
  let navigated = false;
  const loadingStates = [];
  let fieldErrors = {};
  let apiError = null;
  let successMessage = null;
  const inFlightRef = { current: false };

  let resolveLogin;
  const pendingPromise = executeLoginSubmission({
    email: "user@example.com",
    password: "password123",
    login: () => {
      loginCalls += 1;
      return new Promise((resolve) => {
        resolveLogin = resolve;
      });
    },
    onSuccessNavigate: () => {
      navigated = true;
    },
    inFlightRef,
    setIsSubmitting: (val) => loadingStates.push(val),
    setFieldErrors: (val) => {
      fieldErrors = val;
    },
    setApiError: (val) => {
      apiError = val;
    },
    setSuccessMessage: (val) => {
      successMessage = val;
    },
  });

  // Duplicate submission while in-flight must be ignored
  const duplicateResult = await executeLoginSubmission({
    email: "user@example.com",
    password: "password123",
    login: () => {
      loginCalls += 1;
    },
    onSuccessNavigate: () => {},
    inFlightRef,
    setIsSubmitting: () => {},
    setFieldErrors: () => {},
    setApiError: () => {},
    setSuccessMessage: () => {},
  });

  assert.equal(duplicateResult, false);
  assert.equal(loginCalls, 1);

  resolveLogin({ id: "u-1", email: "user@example.com", role: "user" });
  const successResult = await pendingPromise;

  assert.equal(successResult, true);
  assert.equal(navigated, true);
  assert.deepEqual(fieldErrors, {});
  assert.equal(apiError, null);
  assert.match(successMessage, /signed in/i);
  assert.deepEqual(loadingStates, [true, false]);
  assert.equal(inFlightRef.current, false);

  // Failure path
  navigated = false;
  const failResult = await executeLoginSubmission({
    email: "user@example.com",
    password: "wrong",
    login: async () => {
      throw new Error("Invalid email or password.");
    },
    onSuccessNavigate: () => {
      navigated = true;
    },
    inFlightRef,
    setIsSubmitting: () => {},
    setFieldErrors: () => {},
    setApiError: (val) => {
      apiError = val;
    },
    setSuccessMessage: (val) => {
      successMessage = val;
    },
  });

  assert.equal(failResult, false);
  assert.equal(navigated, false);
  assert.equal(apiError, "Invalid email or password.");
  assert.equal(successMessage, null);
  assert.equal(inFlightRef.current, false);
});

test("executeRegisterSubmission handles success, /login navigation, duplicate submit, and API errors", async () => {
  let registerCalls = 0;
  let capturedArgs = null;
  let navPayload = null;
  const loadingStates = [];
  let apiError = null;
  let successMessage = null;
  const inFlightRef = { current: false };

  let resolveRegister;
  const pendingPromise = executeRegisterSubmission({
    fullName: "Alice Smith",
    email: "Alice@Example.com",
    password: "password123",
    confirmPassword: "password123",
    register: (email, password, fullName) => {
      registerCalls += 1;
      capturedArgs = { email, password, fullName };
      return new Promise((resolve) => {
        resolveRegister = resolve;
      });
    },
    onSuccessNavigate: (payload) => {
      navPayload = payload;
    },
    inFlightRef,
    setIsSubmitting: (val) => loadingStates.push(val),
    setFieldErrors: () => {},
    setApiError: (val) => {
      apiError = val;
    },
    setSuccessMessage: (val) => {
      successMessage = val;
    },
  });

  // Duplicate submission while in-flight must be ignored
  const duplicateResult = await executeRegisterSubmission({
    fullName: "Alice Smith",
    email: "Alice@Example.com",
    password: "password123",
    confirmPassword: "password123",
    register: () => {
      registerCalls += 1;
    },
    onSuccessNavigate: () => {},
    inFlightRef,
    setIsSubmitting: () => {},
    setFieldErrors: () => {},
    setApiError: () => {},
    setSuccessMessage: () => {},
  });

  assert.equal(duplicateResult, false);
  assert.equal(registerCalls, 1);

  resolveRegister({ id: "u-2", email: "alice@example.com", role: "user" });
  const successResult = await pendingPromise;

  assert.equal(successResult, true);
  assert.deepEqual(capturedArgs, {
    email: "alice@example.com",
    password: "password123",
    fullName: "Alice Smith",
  });
  assert.deepEqual(navPayload, {
    registeredEmail: "alice@example.com",
    successMessage: "Account created successfully. Please sign in.",
  });
  assert.equal(apiError, null);
  assert.match(successMessage, /account created/i);
  assert.deepEqual(loadingStates, [true, false]);
  assert.equal(inFlightRef.current, false);

  // Failure path
  navPayload = null;
  const failResult = await executeRegisterSubmission({
    fullName: "Alice Smith",
    email: "alice@example.com",
    password: "password123",
    confirmPassword: "password123",
    register: async () => {
      throw new Error("An account with this email already exists.");
    },
    onSuccessNavigate: (payload) => {
      navPayload = payload;
    },
    inFlightRef,
    setIsSubmitting: () => {},
    setFieldErrors: () => {},
    setApiError: (val) => {
      apiError = val;
    },
    setSuccessMessage: (val) => {
      successMessage = val;
    },
  });

  assert.equal(failResult, false);
  assert.equal(navPayload, null);
  assert.equal(apiError, "An account with this email already exists.");
  assert.equal(successMessage, null);
  assert.equal(inFlightRef.current, false);
});
