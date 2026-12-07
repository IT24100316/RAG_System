import { z } from "zod";

import type { SafeUser, UserRecord } from "./user.repository";

/**
 * Matches Python app/schemas/auth.py _EMAIL_RE exactly.
 */
export const EMAIL_REGEX =
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;

export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 128;
export const MAX_EMAIL_LENGTH = 255;
export const MAX_FULL_NAME_LENGTH = 255;

export const emailSchema = z
  .string({
    required_error: "Email is required.",
    invalid_type_error: "Email must be a string.",
  })
  .transform((val) => val.trim().toLowerCase())
  .pipe(
    z
      .string()
      .min(3, "Invalid email address format.")
      .max(MAX_EMAIL_LENGTH, "Email must be 255 characters or fewer.")
      .regex(EMAIL_REGEX, "Invalid email address format.")
  );

export const registerPasswordSchema = z
  .string({
    required_error: "Password is required.",
    invalid_type_error: "Password must be a string.",
  })
  .min(
    MIN_PASSWORD_LENGTH,
    `Password must be between ${MIN_PASSWORD_LENGTH} and ${MAX_PASSWORD_LENGTH} characters.`
  )
  .max(
    MAX_PASSWORD_LENGTH,
    `Password must be between ${MIN_PASSWORD_LENGTH} and ${MAX_PASSWORD_LENGTH} characters.`
  )
  .refine(
    (val) => val.trim().length > 0,
    "Password cannot be blank or whitespace-only."
  );

export const loginPasswordSchema = z
  .string({
    required_error: "Password is required.",
    invalid_type_error: "Password must be a string.",
  })
  .min(1, "Password is required.")
  .max(
    MAX_PASSWORD_LENGTH,
    `Password must be at most ${MAX_PASSWORD_LENGTH} characters.`
  );

export const fullNameSchema = z.preprocess(
  (val) => {
    if (val === undefined || val === null) {
      return null;
    }
    if (typeof val === "string") {
      const trimmed = val.trim();
      return trimmed.length > 0 ? trimmed : null;
    }
    return val;
  },
  z
    .string({ invalid_type_error: "Full name must be a string." })
    .max(MAX_FULL_NAME_LENGTH, "Full name must be 255 characters or fewer.")
    .nullable()
);

/**
 * Registration request payload.
 * Extra client-supplied fields such as role or is_active are stripped and ignored.
 */
export const registerRequestSchema = z
  .object({
    email: emailSchema,
    password: registerPasswordSchema,
    full_name: fullNameSchema.optional().default(null),
  })
  .strip();

export type RegisterRequestInput = z.infer<typeof registerRequestSchema>;

/**
 * Login request payload.
 */
export const loginRequestSchema = z
  .object({
    email: emailSchema,
    password: loginPasswordSchema,
  })
  .strip();

export type LoginRequestInput = z.infer<typeof loginRequestSchema>;

/**
 * Python-compatible snake_case user representation (never exposes passwordHash).
 */
export interface UserResponse {
  id: string;
  email: string;
  full_name: string | null;
  role: string;
  is_active: boolean;
  created_at: string;
}

/**
 * Python-compatible bearer token response returned by POST /api/auth/login.
 */
export interface TokenResponse {
  access_token: string;
  token_type: "bearer";
  expires_in: number;
}

export function toUserResponse(user: SafeUser | UserRecord): UserResponse {
  return {
    id: user.id,
    email: user.email,
    full_name: user.fullName,
    role: user.role,
    is_active: user.isActive,
    created_at: user.createdAt.toISOString(),
  };
}
