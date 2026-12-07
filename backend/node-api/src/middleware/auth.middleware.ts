import type { NextFunction, Request, RequestHandler, Response } from "express";

import { getEnv } from "../config/env";
import { AppError } from "./errorHandler";
import {
  isValidUuid,
  TokenError,
  verifyAccessToken,
  type JwtConfig,
} from "../modules/auth/jwt.service";
import {
  PrismaUserRepository,
  toSafeUser,
  USER_ROLES,
  type SafeUser,
  type UserRepository,
} from "../modules/auth/user.repository";

declare global {
  namespace Express {
    interface Request {
      user?: SafeUser;
    }
  }
}

export const WWW_AUTHENTICATE_BEARER: Record<string, string> = {
  "WWW-Authenticate": "Bearer",
};

export interface AuthenticateMiddlewareOptions {
  userRepository?: UserRepository;
  jwtConfig?: JwtConfig;
}

function extractBearerToken(authorizationHeader: string | undefined): string | null {
  if (typeof authorizationHeader !== "string") {
    return null;
  }
  const match = /^Bearer\s+(\S+)$/i.exec(authorizationHeader.trim());
  if (!match) {
    return null;
  }
  return match[1];
}

/**
 * Create Express middleware that validates a Bearer JWT and loads the active
 * user record from PostgreSQL. Never attaches passwordHash to req.user.
 */
export function createAuthenticateMiddleware(
  options: AuthenticateMiddlewareOptions = {}
): RequestHandler {
  const userRepository = options.userRepository ?? new PrismaUserRepository();

  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    try {
      const token = extractBearerToken(req.headers.authorization);
      if (!token) {
        next(new AppError("Not authenticated.", 401, WWW_AUTHENTICATE_BEARER));
        return;
      }

      const jwtConfig = options.jwtConfig ?? getEnv();
      let userId: string;
      try {
        const payload = verifyAccessToken(token, { config: jwtConfig });
        if (!isValidUuid(payload.sub)) {
          throw new TokenError("Invalid subject UUID.");
        }
        userId = payload.sub;
      } catch (err) {
        if (err instanceof TokenError) {
          next(
            new AppError(
              "Could not validate credentials.",
              401,
              WWW_AUTHENTICATE_BEARER
            )
          );
          return;
        }
        throw err;
      }

      const user = await userRepository.findById(userId);
      if (user === null) {
        next(
          new AppError(
            "Could not validate credentials.",
            401,
            WWW_AUTHENTICATE_BEARER
          )
        );
        return;
      }

      if (!user.isActive) {
        next(new AppError("User account is inactive.", 403));
        return;
      }

      req.user = toSafeUser(user);
      next();
    } catch (err) {
      next(err);
    }
  };
}

/**
 * Default authenticate middleware using PrismaUserRepository and validated environment config.
 */
export const authenticate: RequestHandler = createAuthenticateMiddleware();

/**
 * Enforce administrator role from the database-loaded req.user (never trusts JWT claims).
 */
export const requireAdmin: RequestHandler = (
  req: Request,
  _res: Response,
  next: NextFunction
): void => {
  if (!req.user) {
    next(new AppError("Not authenticated.", 401, WWW_AUTHENTICATE_BEARER));
    return;
  }

  if (req.user.role !== USER_ROLES.ADMIN) {
    next(new AppError("Administrator privileges required.", 403));
    return;
  }

  next();
};
