import { Router, type NextFunction, type Request, type RequestHandler, type Response } from "express";

import { AppError } from "../../middleware/errorHandler";
import { WWW_AUTHENTICATE_BEARER } from "../../middleware/auth.middleware";
import { toUserResponse } from "./auth.schemas";
import type { AuthService } from "./auth.service";

export interface AuthRouterDependencies {
  authService: AuthService;
  authenticate: RequestHandler;
}

export function createAuthRouter({
  authService,
  authenticate,
}: AuthRouterDependencies): Router {
  const router = Router();

  router.post(
    "/register",
    async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        const user = await authService.register(req.body);
        res.status(201).json(user);
      } catch (err) {
        next(err);
      }
    }
  );

  router.post(
    "/login",
    async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        const tokenResponse = await authService.login(req.body);
        res.status(200).json(tokenResponse);
      } catch (err) {
        next(err);
      }
    }
  );

  router.get(
    "/me",
    authenticate,
    (req: Request, res: Response, next: NextFunction): void => {
      if (!req.user) {
        next(new AppError("Not authenticated.", 401, WWW_AUTHENTICATE_BEARER));
        return;
      }
      res.status(200).json(toUserResponse(req.user));
    }
  );

  return router;
}
