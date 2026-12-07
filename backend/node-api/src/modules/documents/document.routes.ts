import {
  Router,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from "express";

import type { DocumentService } from "./document.service";

export interface DocumentRouterDependencies {
  documentService: DocumentService;
  authenticate: RequestHandler;
  requireAdmin: RequestHandler;
}

/**
 * Admin-only document read routes mounted at /api/admin/documents.
 * Every route requires DB-backed JWT authentication and admin authorization.
 */
export function createDocumentRouter({
  documentService,
  authenticate,
  requireAdmin,
}: DocumentRouterDependencies): Router {
  const router = Router();

  router.use(authenticate, requireAdmin);

  router.get(
    "/",
    async (_req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        const result = await documentService.listDocuments();
        res.status(200).json(result);
      } catch (err) {
        next(err);
      }
    }
  );

  router.get(
    "/:documentId",
    async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        const document = await documentService.getDocumentById(
          req.params.documentId
        );
        res.status(200).json(document);
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}
