import dotenv from "dotenv";
import { z } from "zod";

dotenv.config();

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(8000),
  DATABASE_URL: z
    .string()
    .trim()
    .min(1, "DATABASE_URL is required.")
    .refine(
      (val) => val.startsWith("postgresql://") || val.startsWith("postgres://"),
      "DATABASE_URL must start with postgresql:// or postgres://."
    ),
  PYTHON_AI_BASE_URL: z
    .string()
    .trim()
    .url("PYTHON_AI_BASE_URL must be a valid URL.")
    .default("http://127.0.0.1:8001")
    .transform((val) => val.replace(/\/+$/, "")),
  INTERNAL_API_KEY: z.string().trim().min(1, "INTERNAL_API_KEY is required."),
  FRONTEND_ORIGIN: z.string().trim().min(1).default("http://localhost:5173"),
  JWT_SECRET_KEY: z
    .string({ required_error: "JWT_SECRET_KEY is required." })
    .trim()
    .min(1, "JWT_SECRET_KEY is required.")
    .refine(
      (val) => Buffer.byteLength(val, "utf8") >= 32,
      "JWT_SECRET_KEY must be at least 32 bytes long."
    ),
  JWT_ALGORITHM: z
    .string()
    .trim()
    .default("HS256")
    .refine((val) => val === "HS256", "JWT_ALGORITHM must be HS256."),
  ACCESS_TOKEN_EXPIRE_MINUTES: z.coerce
    .number()
    .int("ACCESS_TOKEN_EXPIRE_MINUTES must be an integer.")
    .positive("ACCESS_TOKEN_EXPIRE_MINUTES must be a positive integer.")
    .default(60),
  CONVERSATION_LOCK_TIMEOUT_MINUTES: z.coerce
    .number()
    .int("CONVERSATION_LOCK_TIMEOUT_MINUTES must be an integer.")
    .positive("CONVERSATION_LOCK_TIMEOUT_MINUTES must be a positive integer.")
    .default(5),
  MEMORY_RECENT_TURNS_LIMIT: z.coerce
    .number({
      invalid_type_error: "MEMORY_RECENT_TURNS_LIMIT must be an integer.",
    })
    .int("MEMORY_RECENT_TURNS_LIMIT must be an integer.")
    .positive("MEMORY_RECENT_TURNS_LIMIT must be a positive integer.")
    .default(6),
});

export type AppEnv = z.infer<typeof envSchema>;

export function parseEnv(rawEnv: Record<string, string | undefined> = process.env): AppEnv {
  const result = envSchema.safeParse(rawEnv);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `${issue.path.join(".") || "env"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid environment configuration: ${issues}`);
  }
  return result.data;
}

let cachedEnv: AppEnv | null = null;

export function getEnv(): AppEnv {
  if (!cachedEnv) {
    cachedEnv = parseEnv(process.env);
  }
  return cachedEnv;
}

export function resetEnvCache(): void {
  cachedEnv = null;
}
