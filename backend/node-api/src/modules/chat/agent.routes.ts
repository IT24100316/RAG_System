import {
  Router,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from "express";

import type { AgentService } from "./agent.service";

export interface AgentRouterDependencies {
  agentService: AgentService;
  authenticate: RequestHandler;
}

/**
 * Authenticated user Agentic RAG gateway routes mounted at /api/agent.
 */
export function createAgentRouter({
  agentService,
  authenticate,
}: AgentRouterDependencies): Router {
  const router = Router();

  router.use(authenticate);

  router.post(
    "/query",
    async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        const result = await agentService.query(req.body);
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}
