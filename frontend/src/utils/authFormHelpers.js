export const EMAIL_REGEX =
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;

export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 128;
export const MAX_EMAIL_LENGTH = 255;
export const MAX_FULL_NAME_LENGTH = 255;

export function validateEmail(email) {
  const cleanEmail = typeof email === "string" ? email.trim().toLowerCase() : "";
  if (!cleanEmail) {
    return { valid: false, value: "", error: "Email is required." };
  }
  if (cleanEmail.length > MAX_EMAIL_LENGTH) {
    return {
      valid: false,
      value: cleanEmail,
      error: `Email must be ${MAX_EMAIL_LENGTH} characters or fewer.`,
    };
  }
  if (cleanEmail.length < 3 || !EMAIL_REGEX.test(cleanEmail)) {
    return { valid: false, value: cleanEmail, error: "Invalid email address format." };
  }
  return { valid: true, value: cleanEmail, error: null };
}

export function validateLoginForm({ email, password } = {}) {
  const errors = {};
  const emailCheck = validateEmail(email);
  if (!emailCheck.valid) {
    errors.email = emailCheck.error;
  }

  const rawPassword = typeof password === "string" ? password : "";
  if (rawPassword.length < 1) {
    errors.password = "Password is required.";
  } else if (rawPassword.length > MAX_PASSWORD_LENGTH) {
    errors.password = `Password must be at most ${MAX_PASSWORD_LENGTH} characters.`;
  }

  return {
    valid: Object.keys(errors).length === 0,
    errors,
    values: {
      email: emailCheck.value,
      password: rawPassword,
    },
  };
}

export function validateRegisterForm({
  fullName,
  email,
  password,
  confirmPassword,
} = {}) {
  const errors = {};
  const cleanFullName = typeof fullName === "string" ? fullName.trim() : "";

  if (!cleanFullName) {
    errors.fullName = "Full name is required.";
  } else if (cleanFullName.length > MAX_FULL_NAME_LENGTH) {
    errors.fullName = `Full name must be ${MAX_FULL_NAME_LENGTH} characters or fewer.`;
  }

  const emailCheck = validateEmail(email);
  if (!emailCheck.valid) {
    errors.email = emailCheck.error;
  }

  const rawPassword = typeof password === "string" ? password : "";
  if (!rawPassword) {
    errors.password = "Password is required.";
  } else if (
    rawPassword.length < MIN_PASSWORD_LENGTH ||
    rawPassword.length > MAX_PASSWORD_LENGTH
  ) {
    errors.password = `Password must be between ${MIN_PASSWORD_LENGTH} and ${MAX_PASSWORD_LENGTH} characters.`;
  } else if (rawPassword.trim().length === 0) {
    errors.password = "Password cannot be blank or whitespace-only.";
  }

  const rawConfirm = typeof confirmPassword === "string" ? confirmPassword : "";
  if (!rawConfirm) {
    errors.confirmPassword = "Please confirm your password.";
  } else if (rawConfirm !== rawPassword) {
    errors.confirmPassword = "Passwords do not match.";
  }

  return {
    valid: Object.keys(errors).length === 0,
    errors,
    values: {
      fullName: cleanFullName,
      email: emailCheck.value,
      password: rawPassword,
    },
  };
}

export async function executeLoginSubmission({
  email,
  password,
  login,
  onSuccessNavigate,
  inFlightRef,
  setIsSubmitting,
  setFieldErrors,
  setApiError,
  setSuccessMessage,
}) {
  if (inFlightRef?.current) {
    return false;
  }

  const validation = validateLoginForm({ email, password });
  setFieldErrors(validation.errors);
  setApiError(null);
  setSuccessMessage(null);

  if (!validation.valid) {
    return false;
  }

  if (inFlightRef) {
    inFlightRef.current = true;
  }
  setIsSubmitting(true);

  try {
    await login(validation.values.email, validation.values.password);
    setSuccessMessage("Signed in successfully. Redirecting...");
    onSuccessNavigate();
    return true;
  } catch (err) {
    const message =
      err instanceof Error && err.message
        ? err.message
        : "Unable to sign in. Please check your credentials and try again.";
    setApiError(message);
    return false;
  } finally {
    if (inFlightRef) {
      inFlightRef.current = false;
    }
    setIsSubmitting(false);
  }
}

export async function executeRegisterSubmission({
  fullName,
  email,
  password,
  confirmPassword,
  register,
  onSuccessNavigate,
  inFlightRef,
  setIsSubmitting,
  setFieldErrors,
  setApiError,
  setSuccessMessage,
}) {
  if (inFlightRef?.current) {
    return false;
  }

  const validation = validateRegisterForm({
    fullName,
    email,
    password,
    confirmPassword,
  });
  setFieldErrors(validation.errors);
  setApiError(null);
  setSuccessMessage(null);

  if (!validation.valid) {
    return false;
  }

  if (inFlightRef) {
    inFlightRef.current = true;
  }
  setIsSubmitting(true);

  try {
    await register(
      validation.values.email,
      validation.values.password,
      validation.values.fullName
    );
    const successText = "Account created successfully. Please sign in.";
    setSuccessMessage(successText);
    onSuccessNavigate({
      registeredEmail: validation.values.email,
      successMessage: successText,
    });
    return true;
  } catch (err) {
    const message =
      err instanceof Error && err.message
        ? err.message
        : "Unable to create account. Please review your details and try again.";
    setApiError(message);
    return false;
  } finally {
    if (inFlightRef) {
      inFlightRef.current = false;
    }
    setIsSubmitting(false);
  }
}
