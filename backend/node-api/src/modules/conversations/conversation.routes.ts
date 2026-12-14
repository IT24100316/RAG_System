import {
  Router,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from "express";

import { AppError } from "../../middleware/errorHandler";
import type { ConversationService } from "./conversation.service";

export interface ConversationRouterDependencies {
  conversationService: ConversationService;
  authenticate: RequestHandler;
}

function getAuthenticatedUserId(req: Request): string {
  if (!req.user?.id) {
    throw new AppError("Not authenticated.", 401);
  }
  return req.user.id;
}

/**
 * Authenticated user conversation CRUD routes mounted at /api/conversations.
 * All operations derive ownership strictly from req.user.id.
 */
export function createConversationRouter({
  conversationService,
  authenticate,
}: ConversationRouterDependencies): Router {
  const router = Router();

  router.use(authenticate);

  router.post(
    "/",
    async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        const userId = getAuthenticatedUserId(req);
        const conversation = await conversationService.createConversation(
          userId,
          req.body
        );
        res.status(201).json({ conversation });
      } catch (err) {
        next(err);
      }
    }
  );

  router.get(
    "/",
    async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        const userId = getAuthenticatedUserId(req);
        const result = await conversationService.listConversations(
          userId,
          req.query
        );
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    }
  );

  router.get(
    "/:conversationId",
    async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        const userId = getAuthenticatedUserId(req);
        const result = await conversationService.getConversationWithMessages(
          userId,
          req.params.conversationId
        );
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    }
  );

  router.patch(
    "/:conversationId",
    async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        const userId = getAuthenticatedUserId(req);
        const conversation = await conversationService.updateConversationTitle(
          userId,
          req.params.conversationId,
          req.body
        );
        res.status(200).json({ conversation });
      } catch (err) {
        next(err);
      }
    }
  );

  router.delete(
    "/:conversationId",
    async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        const userId = getAuthenticatedUserId(req);
        const result = await conversationService.deleteConversation(
          userId,
          req.params.conversationId
        );
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    }
  );

  router.post(
    "/:conversationId/messages",
    async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        const userId = getAuthenticatedUserId(req);
        const result = await conversationService.sendMessage(
          userId,
          req.params.conversationId,
          req.body
        );
        res.status(201).json(result);
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}
