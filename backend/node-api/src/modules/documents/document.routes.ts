import {
  Router,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from "express";
import multer from "multer";

import { AppError } from "../../middleware/errorHandler";
import {
  DEFAULT_MAX_UPLOAD_SIZE_MB,
  type DocumentService,
} from "./document.service";

export interface DocumentRouterDependencies {
  documentService: DocumentService;
  authenticate: RequestHandler;
  requireAdmin: RequestHandler;
  maxUploadSizeMb?: number;
}

/**
 * Admin-only document management routes mounted at /api/admin/documents.
 * Every route requires DB-backed JWT authentication and admin authorization.
 */
export function createDocumentRouter({
  documentService,
  authenticate,
  requireAdmin,
  maxUploadSizeMb = DEFAULT_MAX_UPLOAD_SIZE_MB,
}: DocumentRouterDependencies): Router {
  const router = Router();
  const maxFileSizeBytes = maxUploadSizeMb * 1024 * 1024;

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: maxFileSizeBytes,
      files: 1,
    },
  });

  const uploadSingleFile: RequestHandler = (req, res, next) => {
    upload.single("file")(req, res, (err: unknown) => {
      if (!err) {
        next();
        return;
      }
      if (err instanceof multer.MulterError) {
        if (err.code === "LIMIT_FILE_SIZE") {
          next(
            new AppError(
              `File exceeds maximum allowed size of ${maxUploadSizeMb} MB.`,
              413
            )
          );
          return;
        }
        if (err.code === "LIMIT_UNEXPECTED_FILE") {
          next(
            new AppError(
              "Unexpected upload field. Expected multipart field 'file'.",
              422
            )
          );
          return;
        }
        next(new AppError("Invalid multipart file upload.", 400));
        return;
      }
      next(err);
    });
  };

  // Enforce DB-backed JWT authentication and admin RBAC before buffering uploads or touching data.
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

  // Register static /upload route before /:documentId so "upload" is never parsed as a UUID.
  router.post(
    "/upload",
    uploadSingleFile,
    async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        const uploaded = await documentService.uploadDocument(req.file);
        res.status(201).json(uploaded);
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

  router.post(
    "/:documentId/reindex",
    async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        const reindexed = await documentService.reindexDocument(
          req.params.documentId
        );
        res.status(202).json(reindexed);
      } catch (err) {
        next(err);
      }
    }
  );

  router.delete(
    "/:documentId",
    async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        const deleted = await documentService.deleteDocument(
          req.params.documentId
        );
        res.status(200).json(deleted);
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}
