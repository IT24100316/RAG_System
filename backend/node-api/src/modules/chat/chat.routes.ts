import {
  Router,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from "express";

import type { ChatService } from "./chat.service";

export interface ChatRouterDependencies {
  chatService: ChatService;
  authenticate: RequestHandler;
}

/**
 * Authenticated user Basic RAG gateway routes mounted at /api/chat.
 */
export function createChatRouter({
  chatService,
  authenticate,
}: ChatRouterDependencies): Router {
  const router = Router();

  router.use(authenticate);

  router.post(
    "/query",
    async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        const result = await chatService.query(req.body);
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}
