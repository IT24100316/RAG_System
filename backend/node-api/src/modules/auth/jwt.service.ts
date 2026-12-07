import jwt, { type JwtPayload } from "jsonwebtoken";

import { getEnv, type AppEnv } from "../../config/env";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class TokenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TokenError";
  }
}

export type JwtConfig = Pick<
  AppEnv,
  "JWT_SECRET_KEY" | "JWT_ALGORITHM" | "ACCESS_TOKEN_EXPIRE_MINUTES"
>;

export interface AccessTokenPayload {
  sub: string;
  iat: number;
  exp: number;
}

export interface SignAccessTokenOptions {
  config?: JwtConfig;
  expiresInSeconds?: number;
}

export interface VerifyAccessTokenOptions {
  config?: JwtConfig;
}

export function isValidUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_REGEX.test(value.trim());
}

function resolveJwtConfig(override?: JwtConfig): JwtConfig {
  const cfg = override ?? getEnv();
  const secret = typeof cfg.JWT_SECRET_KEY === "string" ? cfg.JWT_SECRET_KEY.trim() : "";
  if (!secret || Buffer.byteLength(secret, "utf8") < 32) {
    throw new TokenError("JWT_SECRET_KEY must be configured and at least 32 bytes long.");
  }

  const algorithm = typeof cfg.JWT_ALGORITHM === "string" ? cfg.JWT_ALGORITHM.trim() : "";
  if (algorithm !== "HS256") {
    throw new TokenError("Unsupported JWT algorithm: only HS256 is permitted.");
  }

  const expireMinutes = cfg.ACCESS_TOKEN_EXPIRE_MINUTES;
  if (
    typeof expireMinutes !== "number" ||
    !Number.isInteger(expireMinutes) ||
    expireMinutes <= 0
  ) {
    throw new TokenError("ACCESS_TOKEN_EXPIRE_MINUTES must be a positive integer.");
  }

  return {
    JWT_SECRET_KEY: secret,
    JWT_ALGORITHM: "HS256",
    ACCESS_TOKEN_EXPIRE_MINUTES: expireMinutes,
  };
}

/**
 * Create a signed HS256 JWT access token containing strictly sub, iat, and exp claims.
 * Never embeds user roles or additional claims.
 */
export function signAccessToken(
  userId: string,
  options: SignAccessTokenOptions = {}
): string {
  if (!isValidUuid(userId)) {
    throw new TokenError("Token subject must be a valid UUID string.");
  }

  const config = resolveJwtConfig(options.config);
  const ttlSeconds =
    options.expiresInSeconds !== undefined
      ? options.expiresInSeconds
      : config.ACCESS_TOKEN_EXPIRE_MINUTES * 60;

  if (typeof ttlSeconds !== "number" || !Number.isFinite(ttlSeconds)) {
    throw new TokenError("Token expiration duration must be a finite number.");
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  const payload: AccessTokenPayload = {
    sub: userId.trim(),
    iat: nowSeconds,
    exp: nowSeconds + Math.trunc(ttlSeconds),
  };

  return jwt.sign(payload, config.JWT_SECRET_KEY, {
    algorithm: "HS256",
  });
}

/**
 * Verify an HS256 JWT access token and strictly validate sub (UUID), iat, and exp claims.
 */
export function verifyAccessToken(
  token: string,
  options: VerifyAccessTokenOptions = {}
): AccessTokenPayload {
  if (typeof token !== "string" || token.trim().length === 0) {
    throw new TokenError("Access token must be a non-empty string.");
  }

  const config = resolveJwtConfig(options.config);
  let decoded: string | JwtPayload;

  try {
    decoded = jwt.verify(token.trim(), config.JWT_SECRET_KEY, {
      algorithms: ["HS256"],
    });
  } catch (err) {
    if (err instanceof jwt.TokenExpiredError) {
      throw new TokenError("Access token has expired.");
    }
    throw new TokenError("Invalid access token.");
  }

  if (!decoded || typeof decoded !== "object") {
    throw new TokenError("Invalid access token payload.");
  }

  const { sub, iat, exp } = decoded;
  if (!isValidUuid(sub)) {
    throw new TokenError("Access token subject is missing or invalid.");
  }
  if (typeof iat !== "number" || !Number.isFinite(iat)) {
    throw new TokenError("Access token iat claim is missing or invalid.");
  }
  if (typeof exp !== "number" || !Number.isFinite(exp)) {
    throw new TokenError("Access token exp claim is missing or invalid.");
  }

  return {
    sub: sub.trim(),
    iat,
    exp,
  };
}
